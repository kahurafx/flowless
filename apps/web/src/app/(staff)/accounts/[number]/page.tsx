import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { CommercialStatusBadge, ServiceStatusBadge } from "@/components/status-badges";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { accountNumberFrom, getAccountPage } from "@/data/accounts";
import { getAccountOperations } from "@/data/billing-ops";
import { CorrectionDialog } from "./operations";
import { ActivationPanel } from "./activation-panel";
import { CommandsSection, CustomerSection, HoldersSection, Overview, ServicePointsSection } from "./account-sections";
import { LifecycleActions } from "./lifecycle-actions";
import { RelocationsPanel } from "./relocations-panel";
import { StatementSection } from "./statement-section";
import {Metadata} from "next";

export const metadata: Metadata = { title: "Account" };

export default function AccountPage({ params, searchParams }: PageProps<"/accounts/[number]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/accounts" />}>
        <ArrowLeftIcon />
        Accounts
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Account params={params} searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Account({ params, searchParams }: Pick<PageProps<"/accounts/[number]">, "params" | "searchParams">) {
  const { number } = await params;
  const page = await getAccountPage(accountNumberFrom(number));
  const { account } = page;
  const ops = await getAccountOperations({ id: account.id, servicePointIds: account.servicePoints.map((s) => s.id) });

  return (
    <>
      <PageHeader
        eyebrow={`Account ${account.number}`}
        title={account.customerName}
        description={
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <CommercialStatusBadge status={account.commercialStatus} />
            <ServiceStatusBadge service={account.serviceStatus === "CONNECTED" ? { state: "CONNECTED" } : { state: "DISCONNECTED", reason: account.serviceStatusReason ?? "" }} />
            {account.serviceStatus === "DISCONNECTED" && account.serviceStatusReason && <span className="text-xs text-muted-foreground">{account.serviceStatusReason}</span>}
          </div>
        }
      />
      <div className="grid gap-6">
        <LifecycleActions page={page} ops={ops} />
        {ops?.canRun && ops.meteringLicensed && ops.periods.length > 0 && (
          <div className="flex flex-wrap gap-2" aria-label="Billing actions">
            <CorrectionDialog accountId={account.id} ops={ops} />
          </div>
        )}
        <Overview page={page} />
        <ActivationPanel page={page} />
        <div className="grid items-start gap-6 lg:grid-cols-2">
          <CustomerSection page={page} />
          <ServicePointsSection page={page} />
        </div>
        <RelocationsPanel page={page} />
        <HoldersSection page={page} />
        <CommandsSection page={page} />
        <Suspense fallback={<Skeleton className="h-48" />}>
          <StatementSection account={{ id: account.id, number: account.number }} searchParams={searchParams} />
        </Suspense>
      </div>
    </>
  );
}
