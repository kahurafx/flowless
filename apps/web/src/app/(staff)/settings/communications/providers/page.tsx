import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getSmsProviders } from "@/data/communications";
import { SmsProviderCard } from "./provider-card";

export const metadata = { title: "SMS providers" };

// N-02, NF-04: SMS provider credentials. Stored encrypted and shown only as masks.
export default function SmsProvidersPage() {
  return (
    <>
      <PageHeader
        title="SMS providers"
        description="Credentials for the service that sends your SMS. They are stored encrypted, shown only as masks and never returned in full. Saving the first time shows the callback addresses once; they carry the secret the provider's delivery reports are checked against. Messages use the first provider that is switched on."
      />
      <Suspense fallback={<Skeleton className="h-96 max-w-4xl" />}>
        <Providers />
      </Suspense>
    </>
  );
}

async function Providers() {
  const d = await getSmsProviders();
  return (
    <div className="grid max-w-4xl gap-6">
      {d.providers.map((p) => (
        <SmsProviderCard key={p.provider} locale={d.locale} timeZone={d.timeZone} view={{ provider: p.provider, configured: p.configured, enabled: p.enabled, version: p.version, masked: p.masked, updatedAt: p.updatedAt?.toISOString() ?? null }} />
      ))}
    </div>
  );
}
