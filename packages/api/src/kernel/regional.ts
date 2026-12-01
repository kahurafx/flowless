import type { Transaction } from "@flowless/db";
import { todayIn, type IsoDate } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { defineSetting, readSetting } from "./config-store";
import { memoInTx } from "./tx-memo";

const isTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

const isLocale = (locale: string) => {
  try {
    return Intl.getCanonicalLocales(locale).length === 1;
  } catch {
    return false;
  }
};

/** Time zone and language (NF-33): billing periods, due dates and documents use them. */
export const regionalSetting = defineSetting({
  key: "kernel.regional",
  module: "kernel",
  label: "Time zone and language",
  description: "The time zone billing periods and due dates are counted in, and the language of documents and messages.",
  schema: z.object({
    timeZone: z.string().refine(isTimeZone, "Unknown time zone"),
    locale: z.string().refine(isLocale, "Unknown language code"),
  }),
  default: { timeZone: "Africa/Nairobi", locale: "en-KE" },
});

/** The setting in force, read once per transaction. */
export const regionalOf = (tx: Transaction) => memoInTx(tx, `setting:${regionalSetting.key}`, () => readSetting(tx, regionalSetting));

export const organizationTimeZone = async (tx: Transaction): Promise<string> => (await regionalOf(tx)).value.timeZone;

/**
 * The organization's calendar date (NF-33). Postings and business dates are organization dates: use this, never the UTC date
 * or the database's `current_date`. For the date of a given instant use `todayIn(timeZone, instant)`.
 */
export async function organizationToday(tx: Transaction, now: Date = new Date()): Promise<IsoDate> {
  return todayIn(await organizationTimeZone(tx), now);
}

/* ---------- the same inside SQL, for reports and reads that compare timestamps with dates ---------- */

/**
 * The organization's time zone as an SQL value: the setting in force for the tenant the transaction runs in, so a query that
 * uses it takes no time zone from its caller.
 */
export const organizationTimeZoneSql = sql`coalesce((
  select c.value ->> 'timeZone' from kernel.config_version c
   where c.key = ${regionalSetting.key} and c.effective_from <= now()
   order by c.effective_from desc, c.version desc limit 1), ${regionalSetting.default.timeZone})`;

/**
 * The instant the date `day` (plus `plusDays`) starts in the organization's zone. A timestamp falls on the dates from..to when it
 * is `>= startOfDaySql(from)` and `< startOfDaySql(to, 1)`. For timestamptz columns only: a `date` column compares with the date.
 */
export const startOfDaySql = (day: string, plusDays = 0) => sql`((${day}::date + ${plusDays}::int)::timestamp at time zone ${organizationTimeZoneSql})`;
