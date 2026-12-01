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
