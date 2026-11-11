import { MESSAGE_PURPOSES, type MessagePurpose } from "@flowless/shared-types";

/** Template text helpers shared by the delivery consumer, the triggers and template management (N-07). Pure. */

const PLACEHOLDER = /\{\{\s*([\w.]+)\s*\}\}/g;

/** The distinct `{{field}}` names in a body, in order of first use. */
export function placeholdersOf(body: string): string[] {
  return [...new Set([...body.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
}

/** Braces that are not a well-formed `{{field}}`: an unclosed or stray pair would be sent to a customer as text. */
export function hasMalformedPlaceholder(body: string): boolean {
  return /\{\{|\}\}/.test(body.replace(PLACEHOLDER, ""));
}

/** Fills `{{field}}` from the event's data. Returns the missing field names when any is absent. */
export function renderTemplate(body: string, data: Record<string, unknown>): { text: string } | { missing: string[] } {
  const missing = new Set<string>();
  const text = body.replace(PLACEHOLDER, (_, field: string) => {
    const value = field.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), data);
    if (value === undefined || value === null || value === "") {
      missing.add(field);
      return "";
    }
    return String(value);
  });
  return missing.size ? { missing: [...missing] } : { text };
}

export function purposeOf(topic: string, data: Record<string, unknown>, templatePurpose?: MessagePurpose): MessagePurpose {
  const given = data.purpose;
  if (typeof given === "string" && (MESSAGE_PURPOSES as readonly string[]).includes(given)) return given as MessagePurpose;
  if (templatePurpose && templatePurpose !== "other") return templatePurpose;
  const t = topic.toLowerCase();
  if (t.includes("invoice")) return "invoice";
  if (t.includes("receipt")) return "receipt";
  if (t.includes("reminder")) return "reminder";
  if (t.includes("disconnect")) return "disconnection_notice";
  if (t.includes("reading")) return "reading_request";
  return "other";
}

const GSM_BASIC = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXTENDED = "^{}\\[~]|€\f";

/** How many SMS segments a text costs: GSM-7 is 160 (153 when joined), anything else is UCS-2 at 70 (67). */
export function smsSegments(text: string): { characters: number; segments: number; encoding: "gsm7" | "ucs2" } {
  const chars = [...text];
  const gsm = chars.every((c) => GSM_BASIC.includes(c) || GSM_EXTENDED.includes(c));
  const units = gsm ? chars.reduce((n, c) => n + (GSM_EXTENDED.includes(c) ? 2 : 1), 0) : chars.reduce((n, c) => n + (c.codePointAt(0)! > 0xffff ? 2 : 1), 0);
  const [single, joined] = gsm ? [160, 153] : [70, 67];
  return { characters: chars.length, segments: units === 0 ? 0 : units <= single ? 1 : Math.ceil(units / joined), encoding: gsm ? "gsm7" : "ucs2" };
}
