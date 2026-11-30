import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getPolicySettings } from "@/data/policy-settings";
import { getSession } from "@/data/session";
import { POLICY_KEYS } from "@/lib/policy-settings";
import { NoticesSettingForm } from "./notices-form";

export const metadata = { title: "Work order settings" };

// W-02, K-07: found only while Work Orders is licensed, as the setting itself is (K-04).
export default function WorkOrderSettingsPage() {
  return (
    <>
      <PageHeader title="Work order settings" description="How people hear about the jobs given to them. Every save is a new version with its history; nothing is overwritten." />
      <Suspense fallback={<Skeleton className="h-72 max-w-4xl" />}>
        <Settings />
      </Suspense>
    </>
  );
}

async function Settings() {
  const [data, { organization }] = await Promise.all([getPolicySettings("work-orders"), getSession()]);
  const s = data.settings[POLICY_KEYS.workOrdersNotifications];
  if (!s) return null;
  const frame = { today: data.today, locale: data.locale, timeZone: data.timeZone, currency: data.currency };
  return (
    <div className="grid max-w-4xl gap-6">
      {/* The form remounts when a newer version arrives, so it starts from what is stored. */}
      <NoticesSettingForm
        key={s.latestVersion}
        meta={{ key: s.key, version: s.version, latestVersion: s.latestVersion, isDefault: s.isDefault, scheduled: s.scheduled, history: s.history }}
        value={s.value}
        frame={frame}
        communicationsLicensed={organization.entitlements.includes("communications")}
      />
    </div>
  );
}
