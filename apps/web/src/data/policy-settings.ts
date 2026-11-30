import { workLevel } from "@flowless/shared-types";
import { connection } from "next/server";
import { listPeople, nameOf } from "./people";
import { getApi, requireModule } from "./session";
import { BILLING_KEYS, COMMUNICATIONS_KEYS, INVENTORY_KEYS, METERING_KEYS, NRW_KEYS, PAYMENTS_KEYS, PORTAL_KEYS, WORK_ORDERS_KEYS, summarizePolicy } from "@/lib/policy-settings";

type Area = "billing" | "metering" | "payments" | "communications" | "portal" | "inventory" | "nrw" | "work-orders";

/**
 * The Billing or Metering configuration settings, each with the version in force, the newest
 * version (what a save is checked against), changes scheduled for later and the history (K-10).
 * Needs the module and `settings:manage`; the configuration procedures enforce the same.
 */
export async function getPolicySettings(area: Area) {
  const [session] = await Promise.all([requireModule(area, "settings:manage"), connection()]);
  const { api } = await getApi();
  const keys: readonly string[] = area === "billing" ? BILLING_KEYS : area === "payments" ? PAYMENTS_KEYS : area === "communications" ? COMMUNICATIONS_KEYS : area === "portal" ? PORTAL_KEYS : area === "inventory" ? INVENTORY_KEYS : area === "nrw" ? NRW_KEYS : area === "work-orders" ? WORK_ORDERS_KEYS : METERING_KEYS;
  const [list, histories, people, areas] = await Promise.all([
    api.config.list(),
    Promise.all(keys.map((key) => api.config.history({ key }))),
    listPeople(),
    area === "metering" ? api.hierarchy.areas({ includeArchived: true }) : Promise.resolve([]),
  ]);
  // N-01: the organization's invoice types, for the per-type bill message switches (none without Tariffs or its read permission).
  const invoiceTypes: { code: string; name: string }[] =
    area === "communications"
      ? await api.tariffs.invoiceTypes.list().then(
          (rows) => rows.filter((r) => r.active).map((r) => ({ code: r.code, name: r.name })),
          () => [],
        )
      : [];
  // R-02: the tariff categories, for the NRW assumed-consumption picker (none without Tariffs or its read permission, then codes are typed).
  const categories: { code: string; name: string }[] =
    area === "nrw"
      ? await api.tariffs.categories.list({}).then(
          (rows) => rows.filter((r) => r.active).map((r) => ({ code: r.code, name: r.name })),
          () => [],
        )
      : [];
  // M-12: the bulk schedules' DMAs and, for each live one, who its reading jobs can go to (null when that cannot be read, such as a DMA outside the member's coverage).
  const allDmas = areas.filter((a) => a.level === "dma");
  const dmas = allDmas.filter((a) => !a.archivedAt).map((a) => ({ value: a.id, label: a.name }));
  const jobsAvailable = workLevel(session.organization.entitlements) === "full";
  const assignees: Record<string, string[] | null> = Object.fromEntries(
    await Promise.all(
      (jobsAvailable ? dmas : []).map(async ({ value: dmaId }) => {
        const userIds = await api.metering.bulk.assignees({ dmaId }).then(
          (r) => r.userIds,
          () => null,
        );
        return [dmaId, userIds] as const;
      }),
    ),
  );
  const summaryNames = {
    dma: (id: string) => allDmas.find((a) => a.id === id)?.name,
    person: (id: string) => nameOf(people, id) ?? undefined,
  };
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
          scheduled: found.scheduled.map((s) => ({ version: s.version, effectiveFrom: s.effectiveFrom.toISOString(), summary: summarizePolicy(key, s.value, summaryNames) })),
          history: histories[i]!.map((v) => ({
            version: v.version,
            effectiveFrom: v.effectiveFrom.toISOString(),
            reason: v.reason,
            by: v.createdByUserId ? (nameOf(people, v.createdByUserId) ?? "A colleague") : "Flowless",
            inForce: v.version === found.version,
            scheduled: v.effectiveFrom.getTime() > now,
            summary: summarizePolicy(key, v.value, summaryNames),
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
    invoiceTypes,
    categories,
    people: people.map((p) => ({ value: p.id, label: p.name })),
    dmas,
    archivedDmas: allDmas.filter((a) => a.archivedAt).map((a) => ({ value: a.id, label: `${a.name} (archived)` })),
    jobsAvailable,
    assignees,
  };
}
export type PolicySettings = Awaited<ReturnType<typeof getPolicySettings>>;
export type PolicySettingData = NonNullable<PolicySettings["settings"][string]>;
