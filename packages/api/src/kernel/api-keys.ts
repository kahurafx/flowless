import { apiKey, withTenant, type Database } from "@flowless/db";
import { isPermission } from "@flowless/shared-types";
import { and, eq, isNull, or, gt, sql } from "drizzle-orm";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Session } from "../trpc";

/*
 * API keys (K-11). A token is `flk_<16 hex prefix>_<64 hex secret>`, shown once. The prefix finds
 * the key's organization (`kernel.api_key_organization`, the one cross-tenant lookup); the secret
 * is checked against its SHA-256 inside that organization's transaction. Revocation and expiry
 * are read from the row on every request, with no cache, and `tenantProcedure` checks them
 * again in the request's own transaction.
 */

const TOKEN = /^flk_([0-9a-f]{16})_([0-9a-f]{64})$/;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Permissions a key may never carry: managing access or integrations through a key would let it widen itself. */
export const KEY_FORBIDDEN_PERMISSIONS = ["access:manage", "integrations:manage", "settings:manage"] as const;

export function newApiToken() {
  const prefix = randomBytes(8).toString("hex");
  const secret = randomBytes(32).toString("hex");
  return { token: `flk_${prefix}_${secret}`, prefix, secretHash: sha256(secret) };
}

export interface AuthenticatedKey {
  organizationId: string;
  keyId: string;
  rateLimitPerMinute: number;
  /** For `createCaller`: a session that `tenantProcedure` recognises as an API key. */
  session: Session;
}

const LAST_USED_GRANULARITY_SECONDS = 60;

/** The key behind a bearer token, or null when it is unknown, wrong, revoked or expired. */
export async function authenticateApiKey(db: Database, token: string, now: Date = new Date()): Promise<AuthenticatedKey | null> {
  const m = TOKEN.exec(token.trim());
  if (!m) return null;
  const [, prefix, secret] = m as unknown as [string, string, string];
  const found = await db.execute<{ organization_id: string | null }>(sql`select kernel.api_key_organization(${prefix}) as organization_id`);
  const organizationId = found[0]?.organization_id;
  if (!organizationId) return null;

  return withTenant(db, organizationId, async (tx) => {
    const [key] = await tx
      .select()
      .from(apiKey)
      .where(and(eq(apiKey.prefix, prefix), isNull(apiKey.revokedAt), or(isNull(apiKey.expiresAt), gt(apiKey.expiresAt, now))));
    if (!key) return null;
    const given = Buffer.from(sha256(secret), "hex");
    const stored = Buffer.from(key.secretHash, "hex");
    if (given.length !== stored.length || !timingSafeEqual(given, stored)) return null;
    if (!key.lastUsedAt || now.getTime() - key.lastUsedAt.getTime() > LAST_USED_GRANULARITY_SECONDS * 1000) {
      await tx.update(apiKey).set({ lastUsedAt: now }).where(eq(apiKey.id, key.id));
    }
    return {
      organizationId,
      keyId: key.id,
      rateLimitPerMinute: key.rateLimitPerMinute,
      session: {
        user: { id: key.createdByUserId, name: `API key: ${key.name}`, email: "api-key@flowless.invalid" },
        session: { id: `api-key-${key.id}`, activeOrganizationId: organizationId },
        member: null,
        apiKey: { keyId: key.id, label: `API key ${key.name} (${key.prefix})` },
      },
    };
  });
}

/** The permissions in a key row that are still in the catalogue. */
export const keyPermissions = (stored: readonly string[]) => stored.filter(isPermission);
