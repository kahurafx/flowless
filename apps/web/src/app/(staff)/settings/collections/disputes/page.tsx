import type { ApprovalPolicy } from "@flowless/shared-types";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getCollectionsMoneySettings, type CollectionsMoneySetting } from "@/data/collections-money-settings";
import { COLLECTIONS_MONEY_KEYS as K } from "@/lib/collections-money-view";
import { ApprovalPolicySettingForm } from "../../accounts/approval-policy-form";
import type { SettingMeta } from "../../accounts/setting-shell";
import { AgeingSettingForm, DisputesSettingForm, WriteOffSettingForm } from "./money-forms";

export const metadata = { title: "Disputes and write-off settings" };

// D-04, D-05, D-06: rebate caps, write-off reasons, ageing buckets and who approves each.
export default function CollectionsMoneySettingsPage() {
  return (
    <>
      <PageHeader
        title="Disputes, write-off and ageing settings"
        description="Rebate limits, the reason codes for write-offs and penalty waivers, the debtor ageing buckets, and who approves a rebate, a write-off and a waiver. Every save is a new version with its history; nothing is overwritten."
      />
      <Suspense fallback={<Skeleton className="h-96 max-w-4xl" />}>
        <Settings />
      </Suspense>
    </>
  );
}

const metaOf = (s: CollectionsMoneySetting): SettingMeta => ({ key: s.key, version: s.version, latestVersion: s.latestVersion, isDefault: s.isDefault, scheduled: s.scheduled, history: s.history });

async function Settings() {
  const data = await getCollectionsMoneySettings();
  const frame = { today: data.today, locale: data.locale, timeZone: data.timeZone, currency: data.currency };
  const s = data.settings;
  // A form remounts when a newer version arrives (its own save, or a reload after a conflict), so it starts from what is stored.
  const at = (key: string) => s[key]?.latestVersion ?? 0;
  const disputes = s[K.disputes];
  const writeOff = s[K.writeOff];
  const ageing = s[K.ageing];
  const policies = [
    { setting: s[K.rebateApproval], title: "Approval: dispute rebate", description: "Who approves a rebate before its credit note is posted. Two levels by default: the accountant, then the manager, each a different person who did not open the case.", amountHint: "for rebates" },
    { setting: s[K.writeOffApproval], title: "Approval: write-off", description: "Who approves writing off a balance. A level with a minimum amount applies only to write-offs of at least that much.", amountHint: "for write-offs" },
    { setting: s[K.waiverApproval], title: "Approval: penalty waiver", description: "Who approves waiving penalty charges. A level with a minimum amount applies only to waivers of at least that much.", amountHint: "for waivers" },
  ];
  return (
    <div className="grid max-w-4xl gap-6">
      {disputes && <DisputesSettingForm key={at(K.disputes)} meta={metaOf(disputes)} value={disputes.value} frame={frame} />}
      {policies[0]!.setting && (
        <ApprovalPolicySettingForm key={at(K.rebateApproval)} meta={metaOf(policies[0]!.setting)} value={policies[0]!.setting.value as ApprovalPolicy} frame={frame} title={policies[0]!.title} description={policies[0]!.description} amountHint={policies[0]!.amountHint} />
      )}
      {writeOff && <WriteOffSettingForm key={at(K.writeOff)} meta={metaOf(writeOff)} value={writeOff.value} frame={frame} />}
      {policies.slice(1).map((p) =>
        p.setting ? <ApprovalPolicySettingForm key={at(p.setting.key)} meta={metaOf(p.setting)} value={p.setting.value as ApprovalPolicy} frame={frame} title={p.title} description={p.description} amountHint={p.amountHint} /> : null,
      )}
      {ageing && <AgeingSettingForm key={at(K.ageing)} meta={metaOf(ageing)} value={ageing.value} frame={frame} />}
    </div>
  );
}
