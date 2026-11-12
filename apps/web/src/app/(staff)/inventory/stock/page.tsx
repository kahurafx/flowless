import Link from "next/link";
import { Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getStockPage } from "@/data/inventory";
import { holderKey, showQuantity } from "@/lib/inventory-view";
import { MovementDialog } from "../stock-dialogs";

export const metadata = { title: "Stock" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// I-01, I-02: what each store holds and what each crew or person holds, both computed from the movement log.
export default function StockPage({ searchParams }: PageProps<"/inventory/stock">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Stock searchParams={searchParams} />
    </Suspense>
  );
}

async function Stock({ searchParams }: { searchParams: PageProps<"/inventory/stock">["searchParams"] }) {
  const p = await searchParams;
  const d = await getStockPage({ item: one(p.item), store: one(p.store) });
  const choices = { items: d.options.items, stores: d.options.stores, holders: d.options.holders, currency: d.currency };
  // Without inventory:issue a technician may record use and returns from their own custody only.
  const self = d.can.issue ? undefined : [{ value: holderKey({ kind: "user", id: d.userId }), label: "Me" }];
  return (
    <>
      <PageHeader
        title="Stock"
        description="What each store holds and what each crew or person holds. Balances are worked out from the movement log; to change one, record a movement. Stock never goes below zero in a store or in someone's custody."
        actions={
          <>
            {d.can.manage && <MovementDialog kind="receive" choices={choices} variant="default" />}
            {d.can.manage && <MovementDialog kind="adjust" choices={choices} />}
            {d.can.manage && <MovementDialog kind="transfer" choices={choices} />}
            {d.can.manage && <MovementDialog kind="writeOff" choices={choices} />}
            {d.can.issue && <MovementDialog kind="issue" choices={choices} />}
            <MovementDialog kind="return" choices={choices} {...(self ? { holders: self } : {})} />
            <MovementDialog kind="consume" choices={choices} {...(self ? { holders: self } : {})} />
          </>
        }
      />
      <ListFilters
        filters={[
          { param: "item", label: "Any item", options: d.filters.items },
          { param: "store", label: "Any store", options: d.filters.stores },
        ]}
      />
      <h2 className="mb-2 font-semibold">In stores</h2>
      <div className="mb-8 overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Stock in stores</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Item</TableHead>
              <TableHead scope="col">Store</TableHead>
              <TableHead scope="col" className="text-right">Quantity</TableHead>
              <TableHead scope="col" className="text-right">Value</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.onHand.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={4} className="h-24 text-center text-muted-foreground">
                  No stock in stores matches.
                </TableCell>
              </TableRow>
            ) : (
              d.onHand.map((r) => (
                <TableRow key={`${r.itemId}-${r.locationId}`}>
                  <TableCell>
                    <Link href={`/inventory/items/${r.itemId}`} className="font-medium text-primary hover:underline">
                      {r.item.code}
                    </Link>
                    <span className="block text-xs text-muted-foreground">{r.item.name}</span>
                  </TableCell>
                  <TableCell>{r.store}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {showQuantity(r.quantity)} {r.item.unit}
                  </TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: r.value, currency: d.currency }} locale={d.locale} />
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <h2 className="mb-2 font-semibold">In custody</h2>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Stock in custody</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Holder</TableHead>
              <TableHead scope="col">Item</TableHead>
              <TableHead scope="col" className="text-right">Quantity</TableHead>
              <TableHead scope="col" className="text-right">Value</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.custody.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={4} className="h-24 text-center text-muted-foreground">
                  Nobody holds stock right now.
                </TableCell>
              </TableRow>
            ) : (
              d.custody.map((r) => (
                <TableRow key={`${r.itemId}-${r.locationId}`}>
                  <TableCell className="font-medium">
                    <Link href={`/inventory/movements?location=${r.locationId}`} className="text-primary hover:underline">
                      {r.holderLabel}
                    </Link>
                  </TableCell>
                  <TableCell>
                    {r.item.code} <span className="text-xs text-muted-foreground">{r.item.name}</span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {showQuantity(r.quantity)} {r.item.unit}
                  </TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: r.value, currency: d.currency }} locale={d.locale} />
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <p className="mt-3 text-sm text-muted-foreground">Meters are counted by serial number on the Meters register, not here.</p>
    </>
  );
}
