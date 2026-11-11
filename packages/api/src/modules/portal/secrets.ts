import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

/*
 * The portal's secrets and codes (NF-05). Codes are never stored in clear: one-time codes and claim
 * codes are keyed hashes (HMAC-SHA256 under the portal secret, so a database leak alone does not let
 * anyone brute-force a six-digit code), session tokens are 256 random bits stored as a SHA-256.
 * Comparisons are constant time.
 */

const DEV_SECRET = "flowless-portal-development-secret-not-for-production";

/** `PORTAL_SECRET`, else `BETTER_AUTH_SECRET`. Production refuses to run without one. */
function secret(): string {
  const configured = process.env.PORTAL_SECRET || process.env.BETTER_AUTH_SECRET;
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") throw new Error("PORTAL_SECRET (or BETTER_AUTH_SECRET) is required for the customer portal");
  return DEV_SECRET;
}

/** A keyed hash of `value` in the namespace `purpose` (so a code hash is never a valid phone hash). */
export function keyed(purpose: string, value: string): string {
  return createHmac("sha256", secret()).update(`${purpose}\u0000${value}`).digest("hex");
}

/** Constant-time equality of two hex digests of equal length (anything else is unequal). */
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

/** A uniformly random numeric code of `length` digits (leading zeros allowed). */
export function newOtp(length: number): string {
  return Array.from({ length }, () => randomInt(0, 10)).join("");
}

export const otpHash = (challengeId: string, code: string) => keyed("otp", `${challengeId}:${code}`);

/** Claim codes avoid look-alike characters (no 0/O, 1/I/L, 2/Z) and are 10 characters: about 47 bits. */
const CLAIM_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ3456789".replace(/Z/g, "");
export function newClaimCode(): string {
  return Array.from({ length: 10 }, () => CLAIM_ALPHABET[randomInt(0, CLAIM_ALPHABET.length)]).join("");
}
/** What the customer typed, as it is hashed: upper case, letters and digits only. */
export const tidyClaimCode = (typed: string) => typed.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const claimHash = (code: string) => keyed("claim", tidyClaimCode(code));
/** The form staff read out and print: XXXXX-XXXXX. */
export const showClaimCode = (code: string) => `${code.slice(0, 5)}-${code.slice(5)}`;

/** A phone or an address as a counter key, so no number or address sits in `rate_event`. */
export const rateKey = (value: string) => keyed("rate", value);

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** `pls_<organization id without dashes>_<64 hex secret>`. The organization is readable without the database. */
const TOKEN = /^pls_([0-9a-f]{32})_([0-9a-f]{64})$/;

export function newSessionToken(organizationId: string) {
  const random = randomBytes(32).toString("hex");
  return { token: `pls_${organizationId.replace(/-/g, "")}_${random}`, hash: sha256(random) };
}

export function parseSessionToken(token: string): { organizationId: string; hash: string } | null {
  const m = TOKEN.exec(token);
  if (!m) return null;
  const id = m[1]!;
  return { organizationId: `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`, hash: sha256(m[2]!) };
}
