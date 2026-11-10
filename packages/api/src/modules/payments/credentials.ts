import { providerCredential, PAYMENT_PROVIDERS, type PaymentProvider } from "@flowless/db/schema/payments";
import type { Transaction } from "@flowless/db";
import { TRPCError } from "@trpc/server";
import { randomBytes } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { adapterFor } from "./providers";
import { openCredentials, sealCredentials } from "./providers/crypto";

/*
 * Per-organization provider credentials (P-11, NF-04, K-10 by its own rules). Each save is a
 * new row of `payments.provider_credential` (append-only, versioned); the whole credential object
 * is sealed with AES-256-GCM bound to the organization and provider, so the database never holds
 * a secret in the clear and a copy moved to another tenant does not open. Procedures return only
 * `masked`. The callback secret (the part of the callback URL that proves a call is the
 * provider's) is generated here, never typed in, and shown once when created or rotated.
 */

interface Stored {
  credentials: Record<string, unknown>;
  callbackSecret: string;
}

export interface CredentialSummary {
  provider: PaymentProvider;
  configured: boolean;
  enabled: boolean;
  version: number;
  masked: Record<string, string>;
  updatedAt: Date | null;
  updatedByUserId: string | null;
  reason: string;
}

const newSecret = () => randomBytes(24).toString("base64url");

/** `<organization id>.<callback secret>`: the `<organization-token>` of `/api/payments/<provider>/<token>/<kind>`. */
export const callbackToken = (organizationId: string, secret: string) => `${organizationId}.${secret}`;

export function splitCallbackToken(token: string): { organizationId: string; secret: string } | null {
  const [organizationId, secret, ...rest] = token.split(".");
  if (rest.length || !secret || !organizationId || !z.uuid().safeParse(organizationId).success) return null;
  return { organizationId, secret };
}

async function newestRow(tx: Transaction, provider: PaymentProvider) {
  const [row] = await tx.select().from(providerCredential).where(eq(providerCredential.provider, provider)).orderBy(desc(providerCredential.version)).limit(1);
  return row;
}

/** What staff may see for every provider: no ciphertext, only masks. */
export async function listCredentials(tx: Transaction): Promise<CredentialSummary[]> {
  const out: CredentialSummary[] = [];
  for (const provider of PAYMENT_PROVIDERS) {
    const [row] = await tx
      .select({ version: providerCredential.version, enabled: providerCredential.enabled, masked: providerCredential.masked, createdAt: providerCredential.createdAt, by: providerCredential.createdByUserId, reason: providerCredential.reason })
      .from(providerCredential)
      .where(eq(providerCredential.provider, provider))
      .orderBy(desc(providerCredential.version))
      .limit(1);
    out.push({ provider, configured: !!row, enabled: row?.enabled ?? false, version: row?.version ?? 0, masked: row?.masked ?? {}, updatedAt: row?.createdAt ?? null, updatedByUserId: row?.by ?? null, reason: row?.reason ?? "" });
  }
  return out;
}

export async function credentialHistory(tx: Transaction, provider: PaymentProvider) {
  return tx
    .select({ version: providerCredential.version, enabled: providerCredential.enabled, masked: providerCredential.masked, createdAt: providerCredential.createdAt, createdByUserId: providerCredential.createdByUserId, reason: providerCredential.reason })
    .from(providerCredential)
    .where(eq(providerCredential.provider, provider))
    .orderBy(desc(providerCredential.version));
}

export interface LoadedCredentials {
  version: number;
  enabled: boolean;
  credentials: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- the adapter's own shape, parsed on the way out
  callbackSecret: string;
}

/** Decrypts the credentials in force. Server-side only: callers inside this module, never a procedure's output. */
export async function loadCredentials(tx: Transaction, organizationId: string, provider: PaymentProvider): Promise<LoadedCredentials | null> {
  const row = await newestRow(tx, provider);
  if (!row) return null;
  const stored = openCredentials<Stored>(row.ciphertext, { organizationId, provider });
  const adapter = adapterFor(provider)!;
  return { version: row.version, enabled: row.enabled, credentials: adapter.credentialsSchema.parse(stored.credentials), callbackSecret: stored.callbackSecret };
}

async function write(env: ActionEnv, provider: PaymentProvider, stored: Stored, enabled: boolean, reason: string, before: CredentialSummary | undefined, action: string) {
  const adapter = adapterFor(provider)!;
  const masked = adapter.mask(stored.credentials);
  const version = (before?.version ?? 0) + 1;
  try {
    await env.tx.insert(providerCredential).values({
      organizationId: env.organizationId,
      provider,
      version,
      enabled,
      ciphertext: sealCredentials(stored, { organizationId: env.organizationId, provider }),
      masked,
      reason,
      createdByUserId: env.actor.userId,
    });
  } catch (error) {
    if ((error as { cause?: { code?: string } }).cause?.code === "23505") throw new TRPCError({ code: "CONFLICT", message: "Someone else changed these credentials; reload and try again" });
    throw error;
  }
  // The audit log gets masks only, never a secret (K-06, NF-04).
  await env.audit({
    action,
    subjectType: "payments.provider_credential",
    subjectId: `${provider}:${version}`,
    before: before?.configured ? { version: before.version, enabled: before.enabled, masked: before.masked } : null,
    after: { version, enabled, masked },
  });
  return { version, masked };
}

/** Saves a new version of a provider's credentials. Returns the callback token only when the secret is new. */
export async function setCredentials(env: ActionEnv, provider: PaymentProvider, input: unknown, reason: string, expectedVersion: number) {
  const adapter = adapterFor(provider);
  if (!adapter) throw new TRPCError({ code: "NOT_FOUND", message: "Unknown provider" });
  const parsed = adapter.credentialsSchema.safeParse(input);
  if (!parsed.success) throw new TRPCError({ code: "BAD_REQUEST", message: `Invalid ${adapter.label} credentials: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}` });
  const summaries = await listCredentials(env.tx);
  const before = summaries.find((s) => s.provider === provider);
  if ((before?.version ?? 0) !== expectedVersion) throw new TRPCError({ code: "CONFLICT", message: "Someone else changed these credentials; reload and try again" });
  const existing = before?.configured ? await loadCredentials(env.tx, env.organizationId, provider) : null;
  const secret = existing?.callbackSecret ?? newSecret();
  const { version, masked } = await write(env, provider, { credentials: parsed.data as Record<string, unknown>, callbackSecret: secret }, true, reason, before, "payments.credentials_set");
  return { version, masked, callbackToken: existing ? null : callbackToken(env.organizationId, secret) };
}

export async function setEnabled(env: ActionEnv, provider: PaymentProvider, enabled: boolean, reason: string) {
  const [before] = (await listCredentials(env.tx)).filter((s) => s.provider === provider);
  const current = await loadCredentials(env.tx, env.organizationId, provider);
  if (!before || !current) throw new TRPCError({ code: "NOT_FOUND", message: "This provider has no credentials yet" });
  if (before.enabled === enabled) return { version: before.version, masked: before.masked };
  return write(env, provider, { credentials: current.credentials, callbackSecret: current.callbackSecret }, enabled, reason, before, enabled ? "payments.credentials_enabled" : "payments.credentials_disabled");
}

/** A new callback secret invalidates the old callback URL at once. Returns the new token, once. */
export async function rotateCallbackSecret(env: ActionEnv, provider: PaymentProvider, reason: string) {
  const [before] = (await listCredentials(env.tx)).filter((s) => s.provider === provider);
  const current = await loadCredentials(env.tx, env.organizationId, provider);
  if (!before || !current) throw new TRPCError({ code: "NOT_FOUND", message: "This provider has no credentials yet" });
  const secret = newSecret();
  await write(env, provider, { credentials: current.credentials, callbackSecret: secret }, current.enabled, reason, before, "payments.callback_secret_rotated");
  return { callbackToken: callbackToken(env.organizationId, secret) };
}
