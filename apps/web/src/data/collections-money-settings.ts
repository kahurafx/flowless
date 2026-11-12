import { connection } from "next/server";
import { listPeople, nameOf } from "./people";
import { getApi, requireModule } from "./session";
import { COLLECTIONS_MONEY_KEY_LIST, summarizeMoneySetting } from "@/lib/collections-money-view";

/**
 * The Disputes, write-off and ageing settings and the three approval policies of Collections' money steps, each with the
 * version in force, the newest version (what a save is checked against), scheduled changes and the history (K-10).
 * Needs Collections and `settings:manage`; the configuration procedures enforce the same.
 */
export async function getCollectionsMoneySettings() {
  const [session] = await Promise.all([requireModule("collections", "settings:manage"), connection()]);
  const { api } = await getApi();
  const keys = COLLECTIONS_MONEY_KEY_LIST;
  const [list, histories, people] = await Promise.all([api.config.list(), Promise.all(keys.map((key) => api.config.history({ key }))), listPeople()]);
  const timeZone = session.organization.settings.timeZone;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const now = Date.now();
  const settings = Object.fromEntries(
    keys.map((key, i) => {
      const found = list.find((s) => s.key === key);
      if (!found) return [key, null] as const;
      return [
        key,
        {
          key,
          label: found.label,
          value: found.value as unknown,
          version: found.version,
          latestVersion: found.latestVersion,
          isDefault: found.isDefault,
          scheduled: found.scheduled.map((s) => ({ version: s.version, effectiveFrom: s.effectiveFrom.toISOString(), summary: summarizeMoneySetting(key, s.value) })),
          history: histories[i]!.map((v) => ({
            version: v.version,
            effectiveFrom: v.effectiveFrom.toISOString(),
            reason: v.reason,
            by: v.createdByUserId ? (nameOf(people, v.createdByUserId) ?? "A colleague") : "Flowless",
            inForce: v.version === found.version,
            scheduled: v.effectiveFrom.getTime() > now,
            summary: summarizeMoneySetting(key, v.value),
          })),
        },
      ] as const;
    }),
  );
  return { settings, today, currency: session.organization.settings.currency, locale: session.organization.settings.locale, timeZone };
}
export type CollectionsMoneySettings = Awaited<ReturnType<typeof getCollectionsMoneySettings>>;
export type CollectionsMoneySetting = NonNullable<CollectionsMoneySettings["settings"][string]>;
