import { connection } from "next/server";
import { listPeople, nameOf } from "./people";
import { getApi, requireModule } from "./session";
import { COLLECTIONS_KEYS, summarizeCollections } from "@/lib/collections-settings";

/**
 * The four Collections settings with the version in force, the newest version (what a save is
 * checked against), changes scheduled for later and the history (K-10). Needs the module and
 * `settings:manage`. Categories (for a stage limited to some) come from Tariffs when it is licensed and readable.
 */
export async function getCollectionSettings() {
  const [session] = await Promise.all([requireModule("collections", "settings:manage"), connection()]);
  const { api } = await getApi();
  const timeZone = session.organization.settings.timeZone;
  const tariffsReadable = session.organization.entitlements.includes("tariffs") && session.access.permissions.includes("tariffs:read");
  const [list, histories, people, categories] = await Promise.all([
    api.config.list(),
    Promise.all(COLLECTIONS_KEYS.map((key) => api.config.history({ key }))),
    listPeople(),
    tariffsReadable ? api.tariffs.categories.list() : Promise.resolve(null),
  ]);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const now = Date.now();
  const settings = Object.fromEntries(
    COLLECTIONS_KEYS.map((key, i) => {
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
          scheduled: found.scheduled.map((s) => ({ version: s.version, effectiveFrom: s.effectiveFrom.toISOString(), summary: summarizeCollections(key, s.value) })),
          history: histories[i]!.map((v) => ({
            version: v.version,
            effectiveFrom: v.effectiveFrom.toISOString(),
            reason: v.reason,
            by: v.createdByUserId ? (nameOf(people, v.createdByUserId) ?? "A colleague") : "Flowless",
            inForce: v.version === found.version,
            scheduled: v.effectiveFrom.getTime() > now,
            summary: summarizeCollections(key, v.value),
          })),
        },
      ] as const;
    }),
  );
  return {
    settings,
    today,
    currency: session.organization.settings.currency,
    locale: session.organization.settings.locale,
    timeZone,
    categories: categories ? categories.map((c) => ({ value: c.id, label: c.name })) : null,
  };
}
export type CollectionSettings = Awaited<ReturnType<typeof getCollectionSettings>>;
export type CollectionSettingData = NonNullable<CollectionSettings["settings"][string]>;
