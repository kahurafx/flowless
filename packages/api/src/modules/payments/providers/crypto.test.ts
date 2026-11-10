import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadKeys, maskValue, openCredentials, sealCredentials } from "./crypto";

const key = () => randomBytes(32).toString("base64");
const ctx = { organizationId: "org-a", provider: "mpesa" };
const secret = { consumerSecret: "super-secret-value-123", passkey: "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919" };

describe("credential encryption (P-11, NF-04)", () => {
  it("round-trips and never contains the plaintext", () => {
    const keys = loadKeys(key());
    const sealed = sealCredentials(secret, ctx, keys);
    expect(sealed).not.toContain("super-secret");
    expect(Buffer.from(sealed.split(".")[4]!, "base64url").toString("utf8")).not.toContain("super-secret");
    expect(openCredentials(sealed, ctx, keys)).toEqual(secret);
  });

  it("uses a fresh nonce each time", () => {
    const keys = loadKeys(key());
    expect(sealCredentials(secret, ctx, keys)).not.toBe(sealCredentials(secret, ctx, keys));
  });

  it("refuses tampered ciphertext, tag and nonce", () => {
    const keys = loadKeys(key());
    const [v, id, nonce, tag, body] = sealCredentials(secret, ctx, keys).split(".") as [string, string, string, string, string];
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    for (const bad of [[v, id, nonce, tag, flip(body)], [v, id, nonce, flip(tag), body], [v, id, flip(nonce), tag, body], [v, id, nonce, tag, ""]]) {
      expect(() => openCredentials(bad.join("."), ctx, keys)).toThrow("cannot be opened");
    }
  });

  it("is bound to the organization and provider", () => {
    const keys = loadKeys(key());
    const sealed = sealCredentials(secret, ctx, keys);
    expect(() => openCredentials(sealed, { ...ctx, organizationId: "org-b" }, keys)).toThrow("cannot be opened");
    expect(() => openCredentials(sealed, { ...ctx, provider: "bank" }, keys)).toThrow("cannot be opened");
  });

  it("opens with an older key during rotation, seals with the first", () => {
    const [oldKey, newKey] = [key(), key()];
    const sealedOld = sealCredentials(secret, ctx, loadKeys(oldKey));
    const rotated = loadKeys(`${newKey},${oldKey}`);
    expect(openCredentials(sealedOld, ctx, rotated)).toEqual(secret);
    expect(sealCredentials(secret, ctx, rotated).split(".")[1]).toBe(rotated[0]!.id);
    expect(() => openCredentials(sealedOld, ctx, loadKeys(newKey))).toThrow("cannot be opened");
  });

  it("requires a 32 byte key", () => {
    expect(() => loadKeys(undefined)).toThrow("PAYMENT_CREDENTIALS_KEY");
    expect(() => loadKeys(Buffer.from("short").toString("base64"))).toThrow("32 bytes");
  });

  it("masks to the last four characters, nothing for short values", () => {
    expect(maskValue("super-secret-value-123")).toBe("••••-123");
    expect(maskValue("abc")).toBe("••••");
  });
});
