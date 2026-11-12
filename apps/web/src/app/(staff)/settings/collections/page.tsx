import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getCollectionSettings, type CollectionSettingData } from "@/data/collection-settings";
import { POLICY_KEYS } from "@/lib/policy-settings";
import type { SettingMeta } from "../accounts/setting-shell";
import { PolicySettingForm } from "../policy-forms";
import { CollectionRulesForm, CommitmentsSettingForm } from "./collection-forms";

export const metadata = { title: "Collections settings" };

const metaOf = (s: CollectionSettingData): SettingMeta => ({ key: s.key, version: s.version, latestVersion: s.latestVersion, isDefault: s.isDefault, scheduled: s.scheduled, history: s.history });

async function Settings() {
  const data = await getCollectionSettings();
  const frame = { today: data.today, locale: data.locale, timeZone: data.timeZone, currency: data.currency };
  const { settings: s } = data;
  // A form remounts when a newer version arrives (its own save, or a reload after a conflict), so it starts from what is stored.
  const at = (key: string) => `${key}@${s[key]?.latestVersion ?? 0}`;
  const rules = s[POLICY_KEYS.collectionsRules];
  const commitments = s[POLICY_KEYS.collectionsCommitments];
  const reconnection = s[POLICY_KEYS.collectionsReconnection];
  const imported = s[POLICY_KEYS.collectionsImported];
  return (
    <div className="grid max-w-4xl gap-6">
      {rules && <CollectionRulesForm key={at(rules.key)} meta={metaOf(rules)} value={rules.value} frame={frame} categories={data.categories} />}
      {commitments && <CommitmentsSettingForm key={at(commitments.key)} meta={metaOf(commitments)} value={commitments.value} frame={frame} />}
      {reconnection && <PolicySettingForm key={at(reconnection.key)} settingKey={reconnection.key} meta={metaOf(reconnection)} value={reconnection.value} frame={frame} />}
      {imported && <PolicySettingForm key={at(imported.key)} settingKey={imported.key} meta={metaOf(imported)} value={imported.value} frame={frame} />}
    </div>
  );
}

// D-01, D-02, D-03: the staged rules, the commitment kinds, the reconnection fee and the imported-arrears switch, one new version per save.
export default function CollectionsSettingsPage() {
  return (
    <>
      <PageHeader title="Collections settings" description="The stages that raise reminders, collector tasks and disconnection candidates, the kinds of payment promise offered, whether a reconnection carries a fee and whether imported legacy arrears are collected. Every save is a new version with its history." />
      <Suspense fallback={<Skeleton className="h-96 max-w-4xl" />}>
        <Settings />
      </Suspense>
    </>
  );
}
