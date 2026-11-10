import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/*
 * Webhook secrets and signatures (K-11). The signing secret is shown once (`whsec_...`) and kept
 * encrypted with AES-256-GCM, because signing needs it back. The key comes from
 * INTEGRATIONS_ENCRYPTION_KEY, or from BETTER_AUTH_SECRET when that is not set.
 *
 * Signature header, on every attempt, with a fresh timestamp:
 *   Flowless-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
 * A subscriber recomputes it, compares in constant time and rejects a timestamp outside its
 * tolerance (default 5 minutes), which is the replay window.
 */

export const SIGNATURE_HEADER = "Flowless-Signature";
export const DEFAULT_TOLERANCE_SECONDS = 300;

export function newWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

function encryptionKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const base = env.INTEGRATIONS_ENCRYPTION_KEY ?? env.BETTER_AUTH_SECRET;
  if (!base) throw new Error("INTEGRATIONS_ENCRYPTION_KEY (or BETTER_AUTH_SECRET) must be set to store webhook secrets");
  return createHash("sha256").update(`flowless.webhook-secret:${base}`).digest();
}

/** `v1.<iv>.<tag>.<ciphertext>`, base64url parts. */
export function encryptSecret(secret: string, env?: NodeJS.ProcessEnv): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(env), iv);
  const body = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

export function decryptSecret(stored: string, env?: NodeJS.ProcessEnv): string {
  const [version, iv, tag, body] = stored.split(".");
  if (version !== "v1" || !iv || !tag || !body) throw new Error("Unknown secret format");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(env), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
}

export const signaturePayload = (timestamp: number, body: string) => `${timestamp}.${body}`;

export function signWebhook(secret: string, body: string, timestamp: number): string {
  const mac = createHmac("sha256", secret).update(signaturePayload(timestamp, body)).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: "malformed" | "stale" | "mismatch" };

/** For subscribers (and our tests): checks the header against the raw body. */
export function verifyWebhookSignature(input: {
  secret: string;
  header: string;
  body: string;
  toleranceSeconds?: number;
  /** Unix seconds; defaults to now. */
  now?: number;
}): SignatureCheck {
  const parts = Object.fromEntries(input.header.split(",").map((p) => p.trim().split("=") as [string, string]));
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isInteger(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return { ok: false, reason: "malformed" };
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - t) > (input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS)) return { ok: false, reason: "stale" };
  const expected = createHmac("sha256", input.secret).update(signaturePayload(t, input.body)).digest();
  const given = Buffer.from(v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected) ? { ok: true } : { ok: false, reason: "mismatch" };
}
