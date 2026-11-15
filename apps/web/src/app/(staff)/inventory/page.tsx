import { PlusIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { LowStockBadge } from "@/components/inventory/badges";
import { ListFilters } from "@/components/list-filters";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listItemsPage } from "@/data/inventory";
import { ITEM_KIND_LABELS, TRACKING_LABELS, itemKindOptions, showQuantity } from "@/lib/inventory-view";
import { LowStockCheckButton } from "./inventory-buttons";

export const metadata = { title: "Inventory items" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// I-01: items with what the stores hold, computed from the movement log, and whether each is at or below its reorder level.
export default function ItemsPage({ searchParams }: PageProps<"/inventory">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Items searchParams={searchParams} />
    </Suspense>
  );
}

async function Items({ searchParams }: { searchParams: PageProps<"/inventory">["searchParams"] }) {
  const p = await searchParams;
  const d = await listItemsPage({ q: one(p.q), kind: one(p.kind), active: one(p.active), low: one(p.low) });
  return (
    <>
      <PageHeader
        title="Inventory items"
        description="Consumables, fittings, tools and meter models. Quantities are worked out from the movement log every time; nothing here edits a balance. Stock at or below an item's reorder level raises a low-stock exception."
        actions={
          <>
            <Button variant="outline" render={<Link href="/exceptions/queue?type=LOW_STOCK" />}>
              Low-stock exceptions
            </Button>
            {d.can.manage && <LowStockCheckButton />}
            {d.can.manage && (
              <Button render={<Link href="/inventory/items/new" />}>
                <PlusIcon />
                New item
              </Button>
            )}
          </>
        }
      />
      <ListFilters
        search={{ placeholder: "Search code or name" }}
        filters={[
          { param: "kind", label: "Any kind", options: itemKindOptions },
          { param: "active", label: "In use", options: [{ value: "yes", label: "In use" }, { value: "no", label: "Out of use" }] },
          { param: "low", label: "Any stock level", options: [{ value: "1", label: "Low stock only" }] },
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Inventory items</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Item</TableHead>
              <TableHead scope="col">Kind</TableHead>
              <TableHead scope="col">Counted</TableHead>
              <TableHead scope="col" className="text-right">In stores</TableHead>
              <TableHead scope="col" className="text-right">Reorder at</TableHead>
              <TableHead scope="col">Charged to customers</TableHead>
              <TableHead scope="col">Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.items.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                  No items match. {d.can.manage ? "Create the first item to start stocking." : ""}
                </TableCell>
              </TableRow>
            ) : (
              d.items.map((i) => (
                <TableRow key={i.id}>
                  <TableCell>
                    <Link href={`/inventory/items/${i.id}`} className="font-medium text-primary hover:underline">
                      {i.code}
                    </Link>
                    <span className="block text-xs text-muted-foreground">{i.name}</span>
                  </TableCell>
                  <TableCell>{ITEM_KIND_LABELS[i.kind]}</TableCell>
                  <TableCell>{TRACKING_LABELS[i.tracking]}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {showQuantity(i.onHandInStores)} <span className="text-muted-foreground">{i.unit}</span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{i.reorderLevel === null ? <span className="text-muted-foreground">None</span> : showQuantity(i.reorderLevel)}</TableCell>
                  <TableCell>{i.billable ? <Badge variant="info">Billable</Badge> : <span className="text-muted-foreground">No</span>}</TableCell>
                  <TableCell>
                    <span className="flex flex-wrap gap-1">
                      {i.belowReorder && i.active && <LowStockBadge />}
                      {!i.active && <Badge variant="outline">Out of use</Badge>}
                      {i.meterModel && <Badge variant="secondary">Meter model</Badge>}
                    </span>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {d.items.length === 500 && <p className="mt-3 text-sm text-muted-foreground">Showing the first 500. Narrow the filters to see others.</p>}
    </>
  );
}
