import { timingSafeEqual } from "node:crypto";

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function parseJsonObject(rawBody: string): Record<string, unknown> {
  const value: unknown = JSON.parse(rawBody);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Callback body is not a JSON object");
  return value as Record<string, unknown>;
}
