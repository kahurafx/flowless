import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/*
 * Authenticated encryption for SMS provider credentials (N-02, NF-04): AES-256-GCM, a fresh
 * 96-bit nonce per seal, and the organization and provider bound in as additional data, so a
 * ciphertext copied to another tenant or provider fails to open. The key comes from
 * `COMMUNICATIONS_CREDENTIALS_KEY`: 32 bytes, base64. For rotation the variable may hold several keys
 * separated by commas: the first seals, any can open (a sealed value names its key by id).
 * Format: `v1.<key id>.<nonce>.<tag>.<ciphertext>`, each part base64url.
 */

export const CREDENTIALS_KEY_ENV = "COMMUNICATIONS_CREDENTIALS_KEY";

interface Key {
  id: string;
  bytes: Buffer;
}

export function loadKeys(raw: string | undefined = process.env[CREDENTIALS_KEY_ENV]): Key[] {
  if (!raw?.trim()) throw new Error(`${CREDENTIALS_KEY_ENV} is not set (see .env.example)`);
  return raw.split(",").map((part) => {
    const bytes = Buffer.from(part.trim(), "base64");
    if (bytes.length !== 32) throw new Error(`${CREDENTIALS_KEY_ENV} must be 32 bytes, base64 encoded`);
    return { id: createHash("sha256").update(bytes).digest("hex").slice(0, 8), bytes };
  });
}

const aad = (organizationId: string, provider: string) => Buffer.from(`flowless:communications:${organizationId}:${provider}`);
const b64 = (buf: Buffer) => buf.toString("base64url");

/** Seals a credential object for one organization and provider. */
export function sealCredentials(value: unknown, context: { organizationId: string; provider: string }, keys = loadKeys()): string {
  const key = keys[0]!;
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.bytes, nonce);
  cipher.setAAD(aad(context.organizationId, context.provider));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return ["v1", key.id, b64(nonce), b64(cipher.getAuthTag()), b64(body)].join(".");
}

/** Opens a sealed value. Throws (without saying why in detail) when the key, context or bytes are wrong. */
export function openCredentials<T = unknown>(sealed: string, context: { organizationId: string; provider: string }, keys = loadKeys()): T {
  const [version, keyId, nonce, tag, body] = sealed.split(".");
  const key = keys.find((k) => k.id === keyId);
  if (version !== "v1" || !key || !nonce || !tag || !body) throw new Error("Stored credentials cannot be opened");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.bytes, Buffer.from(nonce, "base64url"));
    decipher.setAAD(aad(context.organizationId, context.provider));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    const text = Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
    return JSON.parse(text) as T;
  } catch {
    throw new Error("Stored credentials cannot be opened");
  }
}

/** Last four characters behind bullets; short values show nothing of themselves. */
export function maskValue(value: string): string {
  return value.length <= 8 ? "••••" : `••••${value.slice(-4)}`;
}
