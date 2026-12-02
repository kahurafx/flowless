import Link from "next/link";
import { Suspense } from "react";
import { ChargeStatusBadge } from "@/components/inventory/badges";
import { Pager } from "@/components/inventory/pager";
import { ListFilters } from "@/components/list-filters";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getChargesPage } from "@/data/inventory";
import { formatWhen } from "@/lib/dates";
import { CHARGE_REASON_LABELS, PRICING_BASIS_LABELS, canRetryCharge, showQuantity } from "@/lib/inventory-view";
import { RetryChargeButton } from "../inventory-buttons";
import { ACCOUNT_UNAVAILABLE } from "@/lib/account-label";

export const metadata = { title: "Material charges" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// I-05: what happened to the customer charge of each consumption. A skipped or failed one is retried after the cause is fixed.
export default function ChargesPage({ searchParams }: PageProps<"/inventory/charges">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Charges searchParams={searchParams} />
    </Suspense>
  );
}

async function Charges({ searchParams }: { searchParams: PageProps<"/inventory/charges">["searchParams"] }) {
  const p = await searchParams;
  const d = await getChargesPage({ status: one(p.status), item: one(p.item), workOrder: one(p.workOrder), page: one(p.page) });
  return (
    <>
      <PageHeader
        title="Material charges"
        description={
          <>
            Each consumption on a job and what became of its charge to the customer. A charge is made only when charging is switched on in{" "}
            <Link href="/settings/inventory" className="text-primary underline">
              Inventory settings
            </Link>
            , the item is billable and the job is for a customer account. A failed charge also raises an exception in the{" "}
            <Link href="/exceptions/queue?type=MATERIAL_CHARGE_FAILED" className="text-primary underline">
              exception queue
            </Link>
            .
          </>
        }
      />
      <ListFilters
        search={{ param: "workOrder", placeholder: "Filter by job id" }}
        filters={[
          { param: "status", label: "Any outcome", options: d.filters.statuses },
          { param: "item", label: "Any item", options: d.filters.items },
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Material charges, newest first</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">When</TableHead>
              <TableHead scope="col">Item</TableHead>
              <TableHead scope="col">Account</TableHead>
              <TableHead scope="col">Outcome</TableHead>
              <TableHead scope="col" className="text-right">Amount</TableHead>
              <TableHead scope="col">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  No material charges match. Consumptions appear here once they are recorded against a job.
                </TableCell>
              </TableRow>
            ) : (
              d.rows.map((r) => (
                <TableRow key={r.movementId}>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(r.createdAt, d.locale, d.timeZone)}</TableCell>
                  <TableCell>
                    <Link href={`/inventory/items/${r.itemId}`} className="font-medium text-primary hover:underline">
                      {r.itemCode ?? r.itemId.slice(0, 8)}
                    </Link>
                    <span className="block text-xs text-muted-foreground">
                      {showQuantity(r.quantity)}
                      {r.pricingBasis ? `, ${PRICING_BASIS_LABELS[r.pricingBasis as keyof typeof PRICING_BASIS_LABELS] ?? r.pricingBasis}` : ""}
                    </span>
                    {r.workOrderId && <span className="block font-mono text-xs text-muted-foreground">Job {r.workOrderId.slice(0, 8)}</span>}
                  </TableCell>
                  <TableCell>
                    {r.account ? (
                      <Link href={`/accounts/${r.account}`} className="text-primary hover:underline">
                        {r.account}
                      </Link>
                    ) : r.accountId ? (
                      <span className="text-muted-foreground">{ACCOUNT_UNAVAILABLE}</span>
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                    {r.accountName && <span className="block text-xs text-muted-foreground">{r.accountName}</span>}
                  </TableCell>
                  <TableCell className="max-w-72">
                    <ChargeStatusBadge status={r.status} />
                    {r.reasonCode && <span className="mt-1 block text-xs text-muted-foreground">{CHARGE_REASON_LABELS[r.reasonCode]}</span>}
                    {r.detail && <span className="block text-xs text-muted-foreground">{r.detail}</span>}
                    {r.exceptionId && (
                      <Link href="/exceptions/queue?type=MATERIAL_CHARGE_FAILED" className="block text-xs text-primary hover:underline">
                        See the exception
                      </Link>
                    )}
                  </TableCell>
                  <TableCell className="text-right">{r.amount === null ? <span className="text-muted-foreground">-</span> : <MoneyText value={{ amountMinor: r.amount, currency: d.currency }} locale={d.locale} />}</TableCell>
                  <TableCell className="text-right">{d.can.manage && canRetryCharge(r.status, r.reasonCode) && <RetryChargeButton movementId={r.movementId} label={r.itemCode ?? "this item"} />}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <Pager path="/inventory/charges" params={{ status: one(p.status), item: one(p.item), workOrder: one(p.workOrder) }} page={d.page} hasMore={d.hasMore} />
    </>
  );
}
