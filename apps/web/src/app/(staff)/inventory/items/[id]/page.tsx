import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { MoneyText } from "@/components/money-text";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getItemPage } from "@/data/inventory";
import { formatWhen } from "@/lib/dates";
import { ITEM_KIND_LABELS, MOVEMENT_KIND_LABELS, TRACKING_LABELS, itemToForm, showQuantity } from "@/lib/inventory-view";
import { ItemEditor } from "../../item-form";
import { ItemActiveButton } from "../../inventory-buttons";

export const metadata = { title: "Inventory item" };

export default function ItemPage({ params }: PageProps<"/inventory/items/[id]">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Item params={params} />
    </Suspense>
  );
}

async function Item({ params }: { params: PageProps<"/inventory/items/[id]">["params"] }) {
  const { id } = await params;
  const d = await getItemPage(id);
  const i = d.item;
  return (
    <>
      <PageHeader
        eyebrow={`${ITEM_KIND_LABELS[i.kind]}, ${TRACKING_LABELS[i.tracking].toLowerCase()}`}
        title={`${i.code}, ${i.name}`}
        description={d.ownerName ? `Low-stock exceptions go to ${d.ownerName}.` : "No owner: low-stock exceptions wait in the team queue."}
        actions={
          <>
            {!i.active && <Badge variant="outline">Out of use</Badge>}
            {d.can.manage && <ItemActiveButton id={i.id} active={i.active} />}
          </>
        }
      />
      <div className="grid gap-8">
        <section aria-labelledby="held">
          <h2 id="held" className="mb-2 font-semibold">
            Where it is held
          </h2>
          <div className="overflow-x-auto rounded-xl border bg-card">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead scope="col">Place</TableHead>
                  <TableHead scope="col">Kind</TableHead>
                  <TableHead scope="col" className="text-right">Quantity</TableHead>
                  <TableHead scope="col" className="text-right">Value</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {d.positions.length === 0 ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={4} className="h-20 text-center text-muted-foreground">
                      Nothing held yet.
                    </TableCell>
                  </TableRow>
                ) : (
                  d.positions.map((p) => (
                    <TableRow key={p.locationId}>
                      <TableCell>{p.where}</TableCell>
                      <TableCell>{p.locationKind === "store" ? "Store" : "Custody"}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {showQuantity(p.quantity)} {i.unit}
                      </TableCell>
                      <TableCell className="text-right">
                        <MoneyText value={{ amountMinor: p.value, currency: d.currency }} locale={d.locale} />
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </section>

        <section aria-labelledby="edit">
          <h2 id="edit" className="mb-2 font-semibold">
            Details
          </h2>
          <ItemEditor mode="edit" itemId={i.id} initial={itemToForm(i, d.currency)} owners={d.owners} currency={d.currency} canManage={d.can.manage} />
        </section>

        <section aria-labelledby="recent">
          <div className="mb-2 flex items-baseline justify-between">
            <h2 id="recent" className="font-semibold">
              Recent movements
            </h2>
            <Link href={`/inventory/movements?item=${i.id}`} className="text-sm text-primary hover:underline">
              All movements of this item
            </Link>
          </div>
          <ul className="grid gap-1 rounded-xl border bg-card p-3 text-sm">
            {d.recent.length === 0 ? (
              <li className="text-muted-foreground">No movements yet.</li>
            ) : (
              d.recent.map((m) => (
                <li key={m.id} className="flex flex-wrap gap-x-3">
                  <span className="text-muted-foreground">{formatWhen(m.createdAt, d.locale, d.timeZone)}</span>
                  <span>
                    {MOVEMENT_KIND_LABELS[m.kind]} {showQuantity(m.quantity)} {i.unit}
                  </span>
                  <span className="text-muted-foreground">{[m.from && `from ${m.from}`, m.to && `to ${m.to}`].filter(Boolean).join(" ")}</span>
                </li>
              ))
            )}
          </ul>
        </section>
      </div>
    </>
  );
}
