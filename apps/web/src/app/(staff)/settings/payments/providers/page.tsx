import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getProviderCredentials } from "@/data/payments";
import { ProviderCard } from "./provider-card";

export const metadata = { title: "Payment providers" };

// P-11, NF-04: provider credentials. Stored encrypted and shown only as masks.
export default function ProvidersPage() {
  return (
    <>
      <PageHeader
        title="Payment providers"
        description="Credentials for M-Pesa, the bank and card checkout. They are stored encrypted, shown only as masks and never returned in full. Saving the first time gives the callback URLs once; they carry the secret the provider's calls are checked against."
      />
      <Suspense fallback={<Skeleton className="h-96 max-w-4xl" />}>
        <Providers />
      </Suspense>
    </>
  );
}

async function Providers() {
  const d = await getProviderCredentials();
  return (
    <div className="grid max-w-4xl gap-6">
      {d.providers.map((p) => (
        <ProviderCard
          key={p.provider}
          locale={d.locale}
          timeZone={d.timeZone}
          view={{ provider: p.provider, configured: p.configured, enabled: p.enabled, version: p.version, masked: p.masked, updatedAt: p.updatedAt?.toISOString() ?? null, updatedBy: p.updatedBy }}
        />
      ))}
    </div>
  );
}
