import { startOfDayIn } from "@flowless/shared-types";
import { nextDay } from "./account-forms";

/** True for a real calendar day typed as `YYYY-MM-DD`. */
export function isDay(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const parsed = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(text);
}

/** The last instant of the calendar day `day` in the organization's time zone; its first is `startOfDayIn`. */
export const endOfDayIn = (day: string, timeZone: string): Date => new Date(startOfDayIn(nextDay(day), timeZone).getTime() - 1);

/** An instant as a `datetime-local` value ("2026-05-04T09:30") on the organization's clock, not the browser's. */
export function wallTimeIn(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

/** What a `datetime-local` input holds, read on the organization's clock; null when empty or invalid. */
export function instantFromWallTime(text: string, timeZone: string): Date | null {
  const wall = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d/.exec(text);
  if (!wall || !isDay(wall[1]!)) return null;
  const wanted = Date.parse(`${wall[0]}Z`);
  const offsetAt = (at: number) => Date.parse(`${wallTimeIn(new Date(at), timeZone)}Z`) - Math.floor(at / 60_000) * 60_000;
  // Two passes settle on the right offset even across a daylight-saving change.
  return new Date(wanted - offsetAt(wanted - offsetAt(wanted)));
}

/** A moment in the organization's time zone and language (K-10). */
export function formatWhen(value: Date | string, locale: string, timeZone: string, style: "short" | "date" = "short"): string {
  const date = typeof value === "string" ? new Date(value) : value;
  return new Intl.DateTimeFormat(locale, style === "date" ? { dateStyle: "medium", timeZone } : { dateStyle: "medium", timeStyle: "short", timeZone }).format(date);
}

/** "3 hours ago", "in 2 days": for ages and due times next to the exact moment. */
export function relativeTo(value: Date | string, now: Date, locale: string): string {
  const date = typeof value === "string" ? new Date(value) : value;
  const seconds = Math.round((date.getTime() - now.getTime()) / 1000);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
  ];
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const [unit, size] of units) if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
  return format.format(0, "second");
}
