import Link from "next/link";
import { Suspense } from "react";
import { SerialStatusBadge } from "@/components/inventory/badges";
import { Pager } from "@/components/inventory/pager";
import { ListFilters } from "@/components/list-filters";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { MoneyText } from "@/components/money-text";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getSerialsPage } from "@/data/inventory";
import { RegisterSerialsDialog } from "../serial-dialogs";

export const metadata = { title: "Meter register" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// I-01, I-02: every meter by serial number, with where it is now (the newest event of its trail).
export default function SerialsPage({ searchParams }: PageProps<"/inventory/serials">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Serials searchParams={searchParams} />
    </Suspense>
  );
}

async function Serials({ searchParams }: { searchParams: PageProps<"/inventory/serials">["searchParams"] }) {
  const p = await searchParams;
  const d = await getSerialsPage({ item: one(p.item), status: one(p.status), store: one(p.store), q: one(p.q), page: one(p.page) });
  return (
    <>
      <PageHeader
        title="Meter register"
        description="Meters tracked one by one. Status and place come from each meter's custody trail; nothing is stored as a status. This is custody only: Metering owns the meter that is installed and read, and the nightly check compares the two."
        actions={d.can.manage && <RegisterSerialsDialog items={d.options.items} stores={d.options.stores} currency={d.currency} />}
      />
      <ListFilters
        search={{ placeholder: "Serial number starts with" }}
        filters={[
          { param: "item", label: "Any model", options: d.filters.items },
          { param: "status", label: "Any status", options: d.filters.statuses },
          { param: "store", label: "Any store", options: d.filters.stores },
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Meter register</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Serial</TableHead>
              <TableHead scope="col">Model</TableHead>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col">Where</TableHead>
              <TableHead scope="col" className="text-right">Cost</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.units.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  No meters match.
                </TableCell>
              </TableRow>
            ) : (
              d.units.map((u) => (
                <TableRow key={u.id}>
                  <TableCell className="font-mono text-xs">
                    <Link href={`/inventory/serials/${encodeURIComponent(u.serial)}`} className="font-medium text-primary hover:underline">
                      {u.serial}
                    </Link>
                  </TableCell>
                  <TableCell>{u.itemCode}</TableCell>
                  <TableCell>
                    <SerialStatusBadge status={u.status} />
                  </TableCell>
                  <TableCell>{u.place ?? (u.status === "installed" ? <span className="text-muted-foreground">On a service point</span> : <span className="text-muted-foreground">-</span>)}</TableCell>
                  <TableCell className="text-right">{u.unitCost === null ? <span className="text-muted-foreground">-</span> : <MoneyText value={{ amountMinor: u.unitCost, currency: d.currency }} locale={d.locale} />}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <Pager path="/inventory/serials" params={{ item: one(p.item), status: one(p.status), store: one(p.store), q: one(p.q) }} page={d.page} hasMore={d.hasMore} />
    </>
  );
}
