import { createHmac, timingSafeEqual } from "node:crypto";

/** "1234.5" -> 123450n. Exact: no floats, at most `decimals` fraction digits. */
export function parseMinor(value: string | number, decimals = 2): bigint {
  const text = String(value).trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw new Error(`"${text}" is not an amount`);
  const fraction = match[2] ?? "";
  if (fraction.length > decimals && /[1-9]/.test(fraction.slice(decimals))) throw new Error(`"${text}" has more than ${decimals} decimals`);
  return BigInt(match[1]! + fraction.slice(0, decimals).padEnd(decimals, "0"));
}

/** Integer minor units to "1234.50". */
export function formatMajor(amount: bigint, decimals = 2): string {
  const s = amount.toString().padStart(decimals + 1, "0");
  return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`;
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const hmacHex = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("hex");

export function parseJson(rawBody: string): Record<string, unknown> {
  const value: unknown = JSON.parse(rawBody);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Callback body is not a JSON object");
  return value as Record<string, unknown>;
}

/** 254 format from 07xx, 7xx, +254... */
export function toMsisdn(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10) return `254${digits.slice(1)}`;
  if (digits.length === 9) return `254${digits}`;
  throw new Error("Phone number is not a Kenyan mobile number");
}
