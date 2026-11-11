import type { Transaction } from "@flowless/db";
import { customerIdentity, identityCustomer, portalSession } from "@flowless/db/schema/portal";
import type { ModuleKey } from "@flowless/shared-types";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import type { SettingDef } from "../../kernel/config-store";
import type { Notify, NotifyResult } from "../../kernel/notification-store";
import type { AuditNote, CustomerSessionResolver } from "../../trpc";
import { customersByPhone } from "../accounts";
import { newSessionToken, parseSessionToken } from "./secrets";
import { securitySetting } from "./settings";

/*
 * Portal identities, their links to customers and their sessions (U-01). A customer never has a Better
 * Auth user, a membership, a role or a permission: the portal session is this module's own token and
 * `customerProcedure` is the only door it opens.
 *
 * Which customers an identity speaks for (`customerIds`) is decided on every request:
 *  - a `claim_code` link stands until staff unlink it;
 *  - a `phone_match` link stands only while the customer still has a usable contact phone equal to the
 *    identity's, so a changed or removed number takes the access away at once;
 *  - an unlinked pair is never linked again by a phone match (staff's unlink sticks).
 */

/** What the use cases need from the procedure context. */
export interface PortalEnv {
  tx: Transaction;
  organizationId: string;
  audit(note: AuditNote): Promise<void>;
  notify(input: Notify): Promise<NotifyResult>;
  config<T>(def: SettingDef<T>, at?: Date): Promise<T>;
  entitlements(): Promise<ModuleKey[]>;
}

export interface PortalCustomer {
  identityId: string;
  sessionId: string;
  phone: string;
  /** Accounts' customer ids the identity may see, and the only ids a portal read may be given. */
  customerIds: string[];
}

const TOUCH_AFTER_MS = 60_000;

/** The customers an identity speaks for right now (see the rules above). */
export async function linkedCustomerIds(tx: Transaction, identityId: string, phone: string): Promise<string[]> {
  const links = await tx
    .select({ customerId: identityCustomer.customerId, via: identityCustomer.via })
    .from(identityCustomer)
    .where(and(eq(identityCustomer.identityId, identityId), isNull(identityCustomer.unlinkedAt)));
  if (links.length === 0) return [];
  const matching = links.some((l) => l.via === "phone_match") ? new Set(await customersByPhone(tx, phone)) : new Set<string>();
  return [...new Set(links.filter((l) => l.via === "claim_code" || matching.has(l.customerId)).map((l) => l.customerId))];
}

/** Adds a phone-match link for every customer holding the phone that never had a link to this identity. */
export async function refreshPhoneLinks(env: PortalEnv, identityId: string, phone: string): Promise<string[]> {
  const matches = await customersByPhone(env.tx, phone);
  if (matches.length === 0) return [];
  const existing = await env.tx
    .select({ customerId: identityCustomer.customerId })
    .from(identityCustomer)
    .where(and(eq(identityCustomer.identityId, identityId), inArray(identityCustomer.customerId, matches)));
  const had = new Set(existing.map((e) => e.customerId));
  const fresh = matches.filter((m) => !had.has(m));
  if (fresh.length) {
    await env.tx.insert(identityCustomer).values(fresh.map((customerId) => ({ organizationId: env.organizationId, identityId, customerId, via: "phone_match" as const })));
    await env.audit({ action: "portal.customers_linked", subjectType: "portal_identity", subjectId: identityId, after: { customerIds: fresh, via: "phone_match" } });
  }
  return fresh;
}

/** The identity for a phone, created when it does not exist (the caller has already verified the phone or the claim). */
export async function identityFor(env: PortalEnv, phone: string): Promise<typeof customerIdentity.$inferSelect> {
  const [existing] = await env.tx.select().from(customerIdentity).where(eq(customerIdentity.phone, phone));
  if (existing) return existing;
  const [created] = await env.tx.insert(customerIdentity).values({ organizationId: env.organizationId, phone, verifiedAt: new Date() }).returning();
  await env.audit({ action: "portal.identity_created", subjectType: "portal_identity", subjectId: created!.id });
  return created!;
}

/** Opens a session for an active identity. The token is returned once; only its hash is stored. */
export async function openSession(env: PortalEnv, identityId: string, via: "otp" | "claim_code"): Promise<{ token: string; expiresAt: Date }> {
  const { session } = await env.config(securitySetting);
  const { token, hash } = newSessionToken(env.organizationId);
  const expiresAt = new Date(Date.now() + session.ttlHours * 3_600_000);
  const [row] = await env.tx.insert(portalSession).values({ organizationId: env.organizationId, identityId, tokenHash: hash, expiresAt }).returning({ id: portalSession.id });
  await env.tx.update(customerIdentity).set({ lastSignInAt: new Date() }).where(eq(customerIdentity.id, identityId));
  await env.audit({ action: "portal.sign_in", subjectType: "portal_identity", subjectId: identityId, after: { sessionId: row!.id, via } });
  return { token, expiresAt };
}

/** Ends every live session of an identity (disable, sign-out everywhere). Returns how many. */
export async function revokeSessions(tx: Transaction, identityId: string): Promise<number> {
  const rows = await tx
    .update(portalSession)
    .set({ revokedAt: new Date() })
    .where(and(eq(portalSession.identityId, identityId), isNull(portalSession.revokedAt)))
    .returning({ id: portalSession.id });
  return rows.length;
}

/** What the kernel's `customerProcedure` calls: parses the token, finds a live session of an active identity, lists its customers. */
export const portalResolver: CustomerSessionResolver<PortalCustomer> = {
  organizationOf: (token) => parseSessionToken(token)?.organizationId ?? null,
  async resolve(tx, token) {
    const parsed = parseSessionToken(token);
    if (!parsed) return null;
    const now = new Date();
    const [row] = await tx
      .select({ sessionId: portalSession.id, lastSeenAt: portalSession.lastSeenAt, identityId: customerIdentity.id, phone: customerIdentity.phone })
      .from(portalSession)
      .innerJoin(customerIdentity, and(eq(customerIdentity.organizationId, portalSession.organizationId), eq(customerIdentity.id, portalSession.identityId)))
      .where(and(eq(portalSession.tokenHash, parsed.hash), isNull(portalSession.revokedAt), gt(portalSession.expiresAt, now), eq(customerIdentity.status, "active")));
    if (!row) return null;
    if (now.getTime() - row.lastSeenAt.getTime() > TOUCH_AFTER_MS) await tx.update(portalSession).set({ lastSeenAt: now }).where(eq(portalSession.id, row.sessionId));
    return { identityId: row.identityId, sessionId: row.sessionId, phone: row.phone, customerIds: await linkedCustomerIds(tx, row.identityId, row.phone) };
  },
};
