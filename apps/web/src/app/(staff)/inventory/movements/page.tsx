import { ArrowRightIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getMovementsPage } from "@/data/inventory";
import { formatWhen } from "@/lib/dates";
import { MOVEMENT_KIND_LABELS, canReverse, nextMovementCursor, showQuantity } from "@/lib/inventory-view";
import { ReverseDialog } from "../stock-dialogs";

export const metadata = { title: "Stock movements" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// I-01, I-02: the append-only log. A mistake is a reversal, never an edit.
export default function MovementsPage({ searchParams }: PageProps<"/inventory/movements">) {
  return (
    <>
      <PageHeader title="Stock movements" description="Every receipt, issue, return, use, transfer, adjustment and write-off, newest first. The log is never edited: a mistake is undone by a reversal that moves the stock back, and the original stays." />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Movements searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Movements({ searchParams }: { searchParams: PageProps<"/inventory/movements">["searchParams"] }) {
  const p = await searchParams;
  const d = await getMovementsPage({ item: one(p.item), location: one(p.location), workOrder: one(p.workOrder), kind: one(p.kind), before: one(p.before) });
  const cursor = nextMovementCursor(d.rows, d.limit);
  const keep = new URLSearchParams(Object.entries({ item: one(p.item), location: one(p.location), workOrder: one(p.workOrder), kind: one(p.kind) }).flatMap(([k, v]) => (v ? [[k, v]] : [])));
  return (
    <>
      <ListFilters
        search={{ param: "workOrder", placeholder: "Filter by job id" }}
        filters={[
          { param: "item", label: "Any item", options: d.filters.items },
          { param: "location", label: "Any place", options: d.filters.places },
          { param: "kind", label: "Any kind", options: d.filters.kinds },
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Stock movements, newest first</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">When</TableHead>
              <TableHead scope="col">Movement</TableHead>
              <TableHead scope="col">Item</TableHead>
              <TableHead scope="col" className="text-right">Quantity</TableHead>
              <TableHead scope="col">From, to</TableHead>
              <TableHead scope="col" className="text-right">Value</TableHead>
              <TableHead scope="col">Why</TableHead>
              <TableHead scope="col">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={8} className="h-24 text-center text-muted-foreground">
                  No movements match.
                </TableCell>
              </TableRow>
            ) : (
              d.rows.map((m) => (
                <TableRow key={m.id}>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {formatWhen(m.createdAt, d.locale, d.timeZone)}
                    {m.actor && <span className="block text-xs">{m.actor}</span>}
                  </TableCell>
                  <TableCell>
                    <Badge variant={m.kind === "reversal" ? "warning" : "outline"}>{MOVEMENT_KIND_LABELS[m.kind]}</Badge>
                    {m.reversed && <span className="mt-1 block text-xs text-muted-foreground">Reversed</span>}
                  </TableCell>
                  <TableCell>
                    <Link href={`/inventory/items/${m.itemId}`} className="font-medium text-primary hover:underline">
                      {m.itemCode}
                    </Link>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {showQuantity(m.quantity)} {m.itemUnit}
                  </TableCell>
                  <TableCell>
                    <span className="inline-flex flex-wrap items-center gap-1">
                      {m.from ?? <span className="text-muted-foreground">outside</span>}
                      <ArrowRightIcon className="size-3 text-muted-foreground" aria-label="to" />
                      {m.to ?? <span className="text-muted-foreground">used up</span>}
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: m.lineValue, currency: d.currency }} locale={d.locale} tone="plain" />
                  </TableCell>
                  <TableCell className="max-w-64 text-muted-foreground">
                    {m.reason ?? m.note}
                    {m.workOrderId && (
                      <span className="block text-xs">
                        Job{" "}
                        {d.workOrderLinks ? (
                          <Link href={`/work-orders/${m.workOrderId}`} className="font-mono text-primary hover:underline">
                            {m.workOrderId.slice(0, 8)}
                          </Link>
                        ) : (
                          <span className="font-mono">{m.workOrderId.slice(0, 8)}</span>
                        )}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    {d.can.manage && canReverse(m.kind, m.reversed) && <ReverseDialog movementId={m.id} summary={`${MOVEMENT_KIND_LABELS[m.kind]} ${showQuantity(m.quantity)} ${m.itemUnit} of ${m.itemCode}`} />}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {cursor !== null && (
        <div className="mt-3 flex justify-end">
          <Button variant="outline" render={<Link href={`?${new URLSearchParams([...keep, ["before", String(cursor)]]).toString()}`} />}>
            Older movements
            <ArrowRightIcon />
          </Button>
        </div>
      )}
    </>
  );
}
