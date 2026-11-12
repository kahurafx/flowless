import Link from "next/link";
import { Suspense } from "react";
import { SerialStatusBadge } from "@/components/inventory/badges";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getSerialPage } from "@/data/inventory";
import { formatWhen } from "@/lib/dates";
import { SERIAL_EVENT_LABELS, SERIAL_STATUS_LABELS, installedAt } from "@/lib/inventory-view";
import { SerialActions } from "../../serial-dialogs";

export const metadata = { title: "Meter" };

export default function SerialPage({ params }: PageProps<"/inventory/serials/[serial]">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Serial params={params} />
    </Suspense>
  );
}

async function Serial({ params }: { params: PageProps<"/inventory/serials/[serial]">["params"] }) {
  const { serial } = await params;
  const d = await getSerialPage(serial);
  const u = d.unit;
  return (
    <>
      <PageHeader
        eyebrow={`${u.itemCode}, ${u.itemName}`}
        title={u.serial}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <SerialStatusBadge status={u.status} />
            {d.place && <span>{d.place}</span>}
            {u.unitCost !== null && <MoneyText value={{ amountMinor: u.unitCost, currency: d.currency }} locale={d.locale} tone="plain" />}
          </span>
        }
        actions={<SerialActions serial={u.serial} status={u.status} canIssue={d.can.issue} canManage={d.can.manage} stores={d.options.stores} holders={d.options.holders} installedAt={installedAt(d.trail)} />}
      />
      <h2 className="mb-2 font-semibold">Custody trail</h2>
      <ol className="grid gap-2" aria-label="Custody trail, oldest first">
        {d.trail.map((e) => (
          <li key={e.id} className="rounded-xl border bg-card p-3 text-sm">
            <div className="flex flex-wrap items-baseline gap-x-3">
              <span className="font-medium">{SERIAL_EVENT_LABELS[e.kind]}</span>
              <span className="text-muted-foreground">{formatWhen(e.createdAt, d.locale, d.timeZone)}</span>
              {e.actor && <span className="text-muted-foreground">by {e.actor}</span>}
            </div>
            <p className="text-muted-foreground">
              {e.fromStatus ? `${SERIAL_STATUS_LABELS[e.fromStatus]} to ` : "Now "}
              {SERIAL_STATUS_LABELS[e.toStatus]}
              {e.to ? `, ${e.to}` : ""}
              {e.reference && (
                <>
                  {" "}
                  at service point <span className="font-mono text-xs">{e.reference}</span>
                </>
              )}
              {e.reason ? `. ${e.reason}` : ""}
            </p>
          </li>
        ))}
      </ol>
      <p className="mt-4 text-sm text-muted-foreground">
        <Link href="/inventory/serials" className="text-primary hover:underline">
          Back to the register
        </Link>
      </p>
    </>
  );
}
