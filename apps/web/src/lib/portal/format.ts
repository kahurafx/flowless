import { formatMoney } from "@flowless/shared-types";
import { parseAmount } from "../money-input";

/*
 * Display helpers for the customer portal. Money is minor units (bigint) end to end; dates that
 * arrive as `YYYY-MM-DD` are calendar days and are formatted in UTC so they never shift a day. The
 * customer API exposes no organization time zone yet, so moments use `PORTAL_TIME_ZONE`.
 */

/** Used for moments (not calendar days) until the customer API exposes the organization's zone. */
export const PORTAL_TIME_ZONE = "Africa/Nairobi";

export type Lang = "en" | "sw";
export const LANGS: readonly Lang[] = ["en", "sw"];
export const localeOf = (lang: Lang): string => (lang === "sw" ? "sw-KE" : "en-KE");
export const isLang = (value: unknown): value is Lang => value === "en" || value === "sw";

export function money(minor: bigint, currency: string, lang: Lang): string {
  return formatMoney({ amountMinor: minor, currency }, localeOf(lang));
}

/** A calendar day (`YYYY-MM-DD`) as text; anything else is shown as it came. */
export function day(value: string | null | undefined, lang: Lang): string {
  if (!value) return "";
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) return value;
  return new Intl.DateTimeFormat(localeOf(lang), { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${value.slice(0, 10)}T00:00:00Z`));
}

/** A moment in the portal's time zone. */
export function moment(value: Date | string, lang: Lang): string {
  const date = typeof value === "string" ? new Date(value) : value;
  return new Intl.DateTimeFormat(localeOf(lang), { dateStyle: "medium", timeStyle: "short", timeZone: PORTAL_TIME_ZONE }).format(date);
}

/** KES typed in major units ("1,250.50") as minor units; null when it is not an amount. */
export const parseMajorAmount = (text: string, currency: string): bigint | null => parseAmount(text, currency);

/** What a person types for a phone, reduced to what the API expects: digits, with a leading + kept. */
export function cleanPhone(text: string): string {
  const trimmed = text.trim();
  const digits = trimmed.replace(/\D/g, "");
  return trimmed.startsWith("+") ? `+${digits}` : digits;
}

/** True when the typed phone has enough digits to be worth sending (the API decides the rest). */
export const phoneLooksUsable = (text: string): boolean => {
  const n = cleanPhone(text).replace(/\D/g, "").length;
  return n >= 9 && n <= 15;
};

/** Shown phones keep the first three and last three characters (the API already masks the signed-in phone). */
export const maskPhone = (phone: string): string => (phone.length <= 6 ? phone : `${phone.slice(0, 3)}${"•".repeat(phone.length - 6)}${phone.slice(-3)}`);

/** Whole-number text for a meter dial entry; the dial's width is checked by `parseDialValue`. */
export const digitsOnly = (text: string): string => text.replace(/\s+/g, "");
