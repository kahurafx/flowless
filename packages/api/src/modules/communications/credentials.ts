import type { Transaction } from "@flowless/db";
import { smsProviderCredential } from "@flowless/db/schema/communications";
import { SMS_PROVIDERS, type SmsProvider } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { randomBytes } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { adapterFor } from "./providers";
import { openCredentials, sealCredentials } from "./providers/crypto";

/*
 * Per-organization SMS provider configuration (N-02, NF-04), the same rules as Payments'
 * credentials: each save is a new insert-only version, the whole object is sealed with
 * AES-256-GCM bound to the organization and provider, procedures return masks only, and the
 * callback secret (the part of the delivery-report URL that proves a call is the provider's) is
 * generated here and shown once. The newest version is in force.
 */

interface Stored {
  credentials: Record<string, unknown>;
  callbackSecret: string;
}

export interface CredentialSummary {
  provider: SmsProvider;
  configured: boolean;
  enabled: boolean;
  version: number;
  masked: Record<string, string>;
  updatedAt: Date | null;
}

const newSecret = () => randomBytes(24).toString("base64url");

/** `<organization id>.<callback secret>`: the `<token>` of `/api/communications/<provider>/<token>/delivery`. */
export const callbackToken = (organizationId: string, secret: string) => `${organizationId}.${secret}`;

export function splitCallbackToken(token: string): { organizationId: string; secret: string } | null {
  const [organizationId, secret, ...rest] = token.split(".");
  if (rest.length || !secret || !organizationId || !z.uuid().safeParse(organizationId).success) return null;
  return { organizationId, secret };
}

async function newestRow(tx: Transaction, provider: SmsProvider) {
  const [row] = await tx.select().from(smsProviderCredential).where(eq(smsProviderCredential.provider, provider)).orderBy(desc(smsProviderCredential.version)).limit(1);
  return row;
}

export async function listCredentials(tx: Transaction): Promise<CredentialSummary[]> {
  const out: CredentialSummary[] = [];
  for (const provider of SMS_PROVIDERS) {
    const row = await newestRow(tx, provider);
    out.push({ provider, configured: !!row, enabled: row?.enabled ?? false, version: row?.version ?? 0, masked: row?.masked ?? {}, updatedAt: row?.createdAt ?? null });
  }
  return out;
}

export interface LoadedCredentials {
  provider: SmsProvider;
  version: number;
  enabled: boolean;
  credentials: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- the adapter's own shape, parsed on the way out
  callbackSecret: string;
}

/** Decrypts the credentials in force. Server-side only. */
export async function loadCredentials(tx: Transaction, organizationId: string, provider: SmsProvider): Promise<LoadedCredentials | null> {
  const row = await newestRow(tx, provider);
  if (!row) return null;
  const stored = openCredentials<Stored>(row.ciphertext, { organizationId, provider });
  const adapter = adapterFor(provider)!;
  return { provider, version: row.version, enabled: row.enabled, credentials: adapter.credentialsSchema.parse(stored.credentials), callbackSecret: stored.callbackSecret };
}

/** The enabled provider that sends SMS for this organization: the first configured and enabled one, in vocabulary order. */
export async function activeProvider(tx: Transaction, organizationId: string): Promise<LoadedCredentials | null> {
  for (const provider of SMS_PROVIDERS) {
    const loaded = await loadCredentials(tx, organizationId, provider);
    if (loaded?.enabled) return loaded;
  }
  return null;
}

async function write(env: ActionEnv, provider: SmsProvider, stored: Stored, enabled: boolean, reason: string, before: CredentialSummary, action: string) {
  const masked = adapterFor(provider)!.mask(stored.credentials);
  const version = before.version + 1;
  try {
    await env.tx.insert(smsProviderCredential).values({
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
    subjectType: "communications.provider_credential",
    subjectId: `${provider}:${version}`,
    before: before.configured ? { version: before.version, enabled: before.enabled, masked: before.masked } : null,
    after: { version, enabled, masked },
  });
  return { version, masked };
}

/** Saves a new version. Returns the callback token only when the secret is new. */
export async function setCredentials(env: ActionEnv, provider: SmsProvider, input: unknown, reason: string, expectedVersion: number) {
  const adapter = adapterFor(provider);
  if (!adapter) throw new TRPCError({ code: "NOT_FOUND", message: "Unknown provider" });
  const parsed = adapter.credentialsSchema.safeParse(input);
  if (!parsed.success) throw new TRPCError({ code: "BAD_REQUEST", message: `Invalid ${adapter.label} credentials: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}` });
  const before = (await listCredentials(env.tx)).find((s) => s.provider === provider)!;
  if (before.version !== expectedVersion) throw new TRPCError({ code: "CONFLICT", message: "Someone else changed these credentials; reload and try again" });
  const existing = before.configured ? await loadCredentials(env.tx, env.organizationId, provider) : null;
  const secret = existing?.callbackSecret ?? newSecret();
  const { version, masked } = await write(env, provider, { credentials: parsed.data as Record<string, unknown>, callbackSecret: secret }, true, reason, before, "communications.credentials_set");
  return { version, masked, callbackToken: existing ? null : callbackToken(env.organizationId, secret) };
}

export async function setEnabled(env: ActionEnv, provider: SmsProvider, enabled: boolean, reason: string) {
  const before = (await listCredentials(env.tx)).find((s) => s.provider === provider)!;
  const current = await loadCredentials(env.tx, env.organizationId, provider);
  if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "This provider has no credentials yet" });
  if (before.enabled === enabled) return { version: before.version, masked: before.masked };
  return write(env, provider, { credentials: current.credentials, callbackSecret: current.callbackSecret }, enabled, reason, before, enabled ? "communications.credentials_enabled" : "communications.credentials_disabled");
}

/** A new callback secret invalidates the old URL at once. Returns the new token, once. */
export async function rotateCallbackSecret(env: ActionEnv, provider: SmsProvider, reason: string) {
  const before = (await listCredentials(env.tx)).find((s) => s.provider === provider)!;
  const current = await loadCredentials(env.tx, env.organizationId, provider);
  if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "This provider has no credentials yet" });
  const secret = newSecret();
  await write(env, provider, { credentials: current.credentials, callbackSecret: secret }, current.enabled, reason, before, "communications.callback_secret_rotated");
  return { callbackToken: callbackToken(env.organizationId, secret) };
}
