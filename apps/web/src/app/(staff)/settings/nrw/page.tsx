import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getPolicySettings, type PolicySettingData } from "@/data/policy-settings";
import { lossAssumptionStates, NRW_KEYS, POLICY_KEYS } from "@/lib/policy-settings";
import type { SettingMeta } from "../accounts/setting-shell";
import { AssumedConsumptionForm, PolicySettingForm } from "../policy-forms";

export const metadata = { title: "NRW settings" };

const metaOf = (s: PolicySettingData): SettingMeta => ({ key: s.key, version: s.version, latestVersion: s.latestVersion, isDefault: s.isDefault, scheduled: s.scheduled, history: s.history });

// R-01, R-02: what a water balance assumes and how complete it must be; each save is a new version with its history.
export default function NrwSettingsPage() {
  return (
    <>
      <PageHeader title="Non-revenue water settings" description="Consumption assumed for accounts with no meter, the coverage a water balance needs, the loss percentages the organization assumes and the default window. Every save is a new version with its history." />
      <Suspense fallback={<Skeleton className="h-96 max-w-4xl" />}>
        <Settings />
      </Suspense>
    </>
  );
}

async function Settings() {
  const data = await getPolicySettings("nrw");
  const frame = { today: data.today, locale: data.locale, timeZone: data.timeZone, currency: data.currency };
  return (
    <div className="grid max-w-4xl gap-6">
      {NRW_KEYS.map((key) => {
        const s = data.settings[key];
        if (!s) return null;
        const formKey = `${key}@${s.latestVersion}`;
        if (key === POLICY_KEYS.nrwAssumed) return <AssumedConsumptionForm key={formKey} meta={metaOf(s)} value={s.value} frame={frame} categories={data.categories} />;
        if (key === POLICY_KEYS.nrwLoss) {
          return (
            <div key={formKey} className="grid gap-2">
              <ul className="rounded-md border bg-muted/40 px-4 py-3 text-sm" aria-label="Loss assumptions now in force">
                {lossAssumptionStates(s.value).map((a) => (
                  <li key={a.label} className="flex flex-wrap justify-between gap-2">
                    <span>{a.label}</span>
                    <span className={a.set ? "font-medium" : "text-muted-foreground"}>{a.text}</span>
                  </li>
                ))}
              </ul>
              <PolicySettingForm settingKey={key} meta={metaOf(s)} value={s.value} frame={frame} choices={{ people: data.people, stores: [] }} />
            </div>
          );
        }
        return <PolicySettingForm key={formKey} settingKey={key} meta={metaOf(s)} value={s.value} frame={frame} choices={{ people: data.people, stores: [] }} />;
      })}
    </div>
  );
}
