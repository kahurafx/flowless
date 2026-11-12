import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getInventorySettingsOptions } from "@/data/inventory";
import { getPolicySettings, type PolicySettingData } from "@/data/policy-settings";
import { INVENTORY_KEYS } from "@/lib/policy-settings";
import type { SettingMeta } from "../accounts/setting-shell";
import { PolicySettingForm } from "../policy-forms";

export const metadata = { title: "Inventory settings" };

const metaOf = (s: PolicySettingData): SettingMeta => ({ key: s.key, version: s.version, latestVersion: s.latestVersion, isDefault: s.isDefault, scheduled: s.scheduled, history: s.history });

// I-01, I-03, I-05: valuation, the nightly meter check and charging customers for materials; each save is a new version with its history.
export default function InventorySettingsPage() {
  return (
    <>
      <PageHeader title="Inventory settings" description="How stock is valued, what the nightly meter check does and whether materials used on jobs are charged to customers. Every save is a new version with its history; nothing is overwritten." />
      <Suspense fallback={<Skeleton className="h-96 max-w-4xl" />}>
        <Settings />
      </Suspense>
    </>
  );
}

async function Settings() {
  const [data, options] = await Promise.all([getPolicySettings("inventory"), getInventorySettingsOptions()]);
  const frame = { today: data.today, locale: data.locale, timeZone: data.timeZone, currency: data.currency };
  return (
    <div className="grid max-w-4xl gap-6">
      {!options.billingLicensed && <p className="rounded-xl border bg-card p-3 text-sm text-muted-foreground">Billing is not licensed here, so nothing is charged to customers whatever is set below.</p>}
      {INVENTORY_KEYS.map((key) => {
        const s = data.settings[key];
        if (!s) return null;
        // A form remounts when a newer version arrives, so it starts from what is stored.
        return <PolicySettingForm key={`${key}@${s.latestVersion}`} settingKey={key} meta={metaOf(s)} value={s.value} frame={frame} choices={{ people: options.people, stores: options.stores }} />;
      })}
    </div>
  );
}
