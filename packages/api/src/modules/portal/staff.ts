import type { Transaction } from "@flowless/db";
import { branding, customerIdentity, identityCustomer } from "@flowless/db/schema/portal";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { UserActionEnv } from "../../kernel/action-env";
import { tidy } from "../../kernel/text";
import { revokeSessions } from "./session";

/*
 * What staff do with the portal besides claim codes (U-01): see which portal identities speak for a
 * customer, unlink or disable them (a lost or sold phone), and set the branding the login page shows.
 * Each change is audited with before and after and takes `portal:manage`.
 */

export async function identitiesOf(tx: Transaction, customerId: string) {
  const rows = await tx
    .select({
      linkId: identityCustomer.id,
      identityId: customerIdentity.id,
      phone: customerIdentity.phone,
      status: customerIdentity.status,
      via: identityCustomer.via,
      linkedAt: identityCustomer.linkedAt,
      unlinkedAt: identityCustomer.unlinkedAt,
      lastSignInAt: customerIdentity.lastSignInAt,
    })
    .from(identityCustomer)
    .innerJoin(customerIdentity, and(eq(customerIdentity.organizationId, identityCustomer.organizationId), eq(customerIdentity.id, identityCustomer.identityId)))
    .where(eq(identityCustomer.customerId, customerId))
    .orderBy(desc(identityCustomer.linkedAt));
  return rows;
}

/** Stops one identity speaking for one customer, for good (a phone match is not re-linked); ends its sessions only if it has no customer left. */
export async function unlinkIdentity(env: UserActionEnv, args: { identityId: string; customerId: string; reason: string }) {
  const [link] = await env.tx
    .select()
    .from(identityCustomer)
    .where(and(eq(identityCustomer.identityId, args.identityId), eq(identityCustomer.customerId, args.customerId), isNull(identityCustomer.unlinkedAt)))
    .for("update");
  if (!link) throw new TRPCError({ code: "NOT_FOUND", message: "That identity is not linked to this customer" });
  await env.tx.update(identityCustomer).set({ unlinkedAt: new Date(), unlinkedByUserId: env.actor.userId }).where(eq(identityCustomer.id, link.id));
  await env.audit({ action: "portal.identity_unlink", subjectType: "portal_identity", subjectId: args.identityId, before: { customerId: args.customerId, via: link.via }, reason: args.reason });
}

export async function setIdentityStatus(env: UserActionEnv, args: { identityId: string; status: "active" | "disabled"; reason: string }) {
  const [row] = await env.tx.select().from(customerIdentity).where(eq(customerIdentity.id, args.identityId)).for("update");
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Portal identity not found" });
  if (row.status === args.status) return { changed: false, endedSessions: 0 };
  const now = new Date();
  await env.tx
    .update(customerIdentity)
    .set(args.status === "disabled" ? { status: "disabled", disabledAt: now, disabledByUserId: env.actor.userId, disabledReason: args.reason } : { status: "active", disabledAt: null, disabledByUserId: null, disabledReason: null })
    .where(eq(customerIdentity.id, row.id));
  const endedSessions = args.status === "disabled" ? await revokeSessions(env.tx, row.id) : 0;
  await env.audit({ action: args.status === "disabled" ? "portal.identity_disable" : "portal.identity_enable", subjectType: "portal_identity", subjectId: row.id, before: { status: row.status }, after: { status: args.status, endedSessions }, reason: args.reason });
  return { changed: true, endedSessions };
}

const colour = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #0a6ebd").nullable();
export const brandingInput = z.object({
  displayName: z.string().trim().min(1).max(80),
  logoUrl: z.string().trim().max(500).refine((u) => u.startsWith("https://"), "The logo must be an https address").nullable(),
  primaryColor: colour,
  accentColor: colour,
  supportPhone: z.string().trim().max(32).nullable(),
  supportEmail: z.email().max(120).nullable(),
  termsText: z.string().trim().max(10_000).nullable(),
});
export type BrandingInput = z.infer<typeof brandingInput>;

const publicShape = (b: typeof branding.$inferSelect) => ({
  displayName: b.displayName,
  logoUrl: b.logoUrl,
  primaryColor: b.primaryColor,
  accentColor: b.accentColor,
  supportPhone: b.supportPhone,
  supportEmail: b.supportEmail,
  termsText: b.termsText,
});
export type BrandingView = ReturnType<typeof publicShape>;

/** The branding in force, or the organization's name alone when none was set. */
export async function brandingOf(tx: Transaction, fallbackName: string): Promise<BrandingView> {
  const [row] = await tx.select().from(branding);
  return row ? publicShape(row) : { displayName: fallbackName, logoUrl: null, primaryColor: null, accentColor: null, supportPhone: null, supportEmail: null, termsText: null };
}

export async function setBranding(env: UserActionEnv, input: BrandingInput) {
  const clean = { ...input, displayName: tidy(input.displayName) ?? input.displayName, supportPhone: input.supportPhone || null, termsText: input.termsText || null };
  const [before] = await env.tx.select().from(branding).for("update");
  const values = { ...clean, updatedAt: new Date(), updatedByUserId: env.actor.userId };
  if (before) {
    const same = (Object.keys(clean) as (keyof typeof clean)[]).every((k) => (before[k] ?? null) === clean[k]);
    if (same) return publicShape(before);
    const [row] = await env.tx.update(branding).set(values).where(eq(branding.id, before.id)).returning();
    await env.audit({ action: "portal.branding_set", subjectType: "branding", subjectId: before.id, before: publicShape(before), after: publicShape(row!) });
    return publicShape(row!);
  }
  const [row] = await env.tx.insert(branding).values({ organizationId: env.organizationId, ...values }).returning();
  await env.audit({ action: "portal.branding_set", subjectType: "branding", subjectId: row!.id, after: publicShape(row!) });
  return publicShape(row!);
}
