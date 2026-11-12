import Link from "next/link";
import { Fragment, Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getValuationPage } from "@/data/inventory";
import { showQuantity } from "@/lib/inventory-view";

export const metadata = { title: "Stock valuation" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// I-01: quantity and value per item, in stores and in custody. Weighted average, rounded once per line when each line was written.
export default function ValuationPage({ searchParams }: PageProps<"/inventory/valuation">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Valuation searchParams={searchParams} />
    </Suspense>
  );
}

async function Valuation({ searchParams }: { searchParams: PageProps<"/inventory/valuation">["searchParams"] }) {
  const p = await searchParams;
  const d = await getValuationPage({ item: one(p.item), detail: one(p.detail) });
  const r = d.report;
  const toggle = new URLSearchParams(Object.entries({ item: one(p.item), ...(d.detail ? {} : { detail: "1" }) }).flatMap(([k, v]) => (v ? [[k, v]] : [])));
  return (
    <>
      <PageHeader
        title="Stock valuation"
        description={`Worked out from the movement log every time you open it, using ${r.method === "weighted_average" ? "weighted average cost" : r.method}. Meters count at their unit cost while held in a store or by a person; installed and retired meters have left the books.`}
        actions={
          <Button variant="outline" render={<Link href={`?${toggle.toString()}`} />}>
            {d.detail ? "Hide places" : "Show each place"}
          </Button>
        }
      />
      <ListFilters filters={[{ param: "item", label: "All items", options: d.items }]} />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Stock valuation by item</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Item</TableHead>
              <TableHead scope="col" className="text-right">In stores</TableHead>
              <TableHead scope="col" className="text-right">In custody</TableHead>
              <TableHead scope="col" className="text-right">Average cost</TableHead>
              <TableHead scope="col" className="text-right">Value</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {r.rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  No stock is held.
                </TableCell>
              </TableRow>
            ) : (
              r.rows.map((row) => (
                <Fragment key={row.itemId}>
                  <TableRow>
                    <TableCell>
                      <Link href={`/inventory/items/${row.itemId}`} className="font-medium text-primary hover:underline">
                        {row.code}
                      </Link>
                      <span className="block text-xs text-muted-foreground">{row.name}</span>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {showQuantity(row.inStores)} {row.unit}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {showQuantity(row.inCustody)} {row.unit}
                    </TableCell>
                    <TableCell className="text-right">{row.averageCost === null ? <span className="text-muted-foreground">-</span> : <MoneyText value={{ amountMinor: row.averageCost, currency: r.currency }} locale={d.locale} />}</TableCell>
                    <TableCell className="text-right">
                      <MoneyText value={{ amountMinor: row.value, currency: r.currency }} locale={d.locale} />
                    </TableCell>
                  </TableRow>
                  {row.locations.map((x) => (
                    <TableRow key={x.locationId} className="bg-muted/30">
                      <TableCell className="pl-8 text-muted-foreground">
                        {x.label} <span className="text-xs">({x.kind === "store" ? "store" : "custody"})</span>
                      </TableCell>
                      <TableCell className="text-right tabular-nums text-muted-foreground">{x.kind === "store" ? `${showQuantity(x.quantity)} ${row.unit}` : ""}</TableCell>
                      <TableCell className="text-right tabular-nums text-muted-foreground">{x.kind === "holder" ? `${showQuantity(x.quantity)} ${row.unit}` : ""}</TableCell>
                      <TableCell />
                      <TableCell className="text-right">
                        <MoneyText value={{ amountMinor: x.value, currency: r.currency }} locale={d.locale} />
                      </TableCell>
                    </TableRow>
                  ))}
                </Fragment>
              ))
            )}
          </TableBody>
          {r.rows.length > 0 && (
            <tfoot>
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={4} className="text-right font-semibold">
                  Total value
                </TableCell>
                <TableCell className="text-right font-semibold">
                  <MoneyText value={{ amountMinor: r.totalValue, currency: r.currency }} locale={d.locale} />
                </TableCell>
              </TableRow>
            </tfoot>
          )}
        </Table>
      </div>
    </>
  );
}
