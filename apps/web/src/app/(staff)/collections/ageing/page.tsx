import { AGEING_DIMENSIONS, money } from "@flowless/shared-types";
import Link from "next/link";
import { Suspense } from "react";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getAgeingPage } from "@/data/collections-money";
import { AGEING_DIMENSION_LABELS, groupLabel } from "@/lib/collections-money-view";
import { ExportButton } from "./export-button";

export const metadata = { title: "Debtor ageing" };

// D-06: what customers owe by how long it has been due, by zone, category and collector.
export default function AgeingPage({ searchParams }: PageProps<"/collections/ageing">) {
  return (
    <>
      <PageHeader
        title="Debtor ageing"
        description="What customers owe, by days past the due date. Worked out when you open the page from the open bills and the ledger, so it is never out of date. The bucket limits are set in the ageing settings."
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Report searchParams={searchParams} />
      </Suspense>
    </>
  );
}

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

async function Report({ searchParams }: { searchParams: PageProps<"/collections/ageing">["searchParams"] }) {
  const params = await searchParams;
  const d = await getAgeingPage({ groupBy: Array.isArray(params.groupBy) ? params.groupBy.join(",") : one(params.groupBy), asOf: one(params.asOf), after: one(params.after) });
  const r = d.report;
  const m = (v: bigint) => <MoneyText value={money(v, d.currency)} locale={d.locale} />;
  const collectorName = (id: string) => d.people.find((p) => p.id === id)?.name ?? "A colleague";
  const groupParam = d.groupBy.join(",");
  const page = (offset: number) => `/collections/ageing?${new URLSearchParams({ groupBy: groupParam, asOf: d.asOf, ...(offset > 0 ? { after: String(offset) } : {}) }).toString()}`;
  const importedHeading = r.includesImported ? "Of which imported" : "Imported (not in buckets)";
  return (
    <div className="grid gap-4">
      <form method="get" className="flex flex-wrap items-end gap-4 rounded-xl border bg-card p-4" aria-label="Choose the grouping">
        <fieldset className="grid gap-1.5">
          <legend className="text-sm font-medium">Group by</legend>
          <div className="flex flex-wrap gap-4">
            {AGEING_DIMENSIONS.map((dim) => (
              <label key={dim} className="flex min-h-9 items-center gap-2 text-sm">
                <input type="checkbox" name="groupBy" value={dim} defaultChecked={d.groupBy.includes(dim)} className="size-4" />
                {AGEING_DIMENSION_LABELS[dim]}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="grid gap-1.5">
          <Label htmlFor="asOf">As of</Label>
          <Input id="asOf" type="date" name="asOf" defaultValue={d.asOf} className="w-44" />
        </div>
        <Button type="submit" variant="outline">
          Show
        </Button>
        <ExportButton groupBy={groupParam} asOf={d.asOf} />
      </form>

      <p className="text-sm text-muted-foreground">
        {r.includesImported
          ? "Imported legacy arrears are counted in the buckets (the setting is on); the last column shows how much of each total they are."
          : "Imported legacy arrears are not in the buckets: the last column shows them separately, so native debt and migrated debt are never mixed."}
      </p>

      <div className="overflow-x-auto rounded-xl border bg-card" role="region" aria-label="Debtor ageing" tabIndex={0}>
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {d.groupBy.map((dim) => (
                <TableHead key={dim}>{AGEING_DIMENSION_LABELS[dim]}</TableHead>
              ))}
              <TableHead className="text-right">Accounts</TableHead>
              {r.buckets.map((b) => (
                <TableHead key={b.key} className="text-right">
                  {b.label}
                </TableHead>
              ))}
              <TableHead className="text-right">Total</TableHead>
              <TableHead className="text-right">{importedHeading}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {r.rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={d.groupBy.length + r.buckets.length + 3} className="h-24 text-center text-muted-foreground">
                  Nobody owes anything as of this date.
                </TableCell>
              </TableRow>
            ) : (
              r.rows.map((row, i) => (
                <TableRow key={`${row.zoneId}|${row.categoryId}|${row.collectorUserId}|${i}`}>
                  {d.groupBy.map((dim) => (
                    <TableCell key={dim}>{groupLabel(row, dim, collectorName)}</TableCell>
                  ))}
                  <TableCell className="text-right tabular">{row.accounts}</TableCell>
                  {row.amounts.map((a, j) => (
                    <TableCell key={j} className="text-right">
                      {m(a)}
                    </TableCell>
                  ))}
                  <TableCell className="text-right font-medium">{m(row.total)}</TableCell>
                  <TableCell className="text-right text-muted-foreground">{m(row.imported)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
          <TableFooter>
            <TableRow>
              <TableCell colSpan={d.groupBy.length} className="font-medium">
                Total, every group
              </TableCell>
              <TableCell className="text-right tabular">{r.totals.accounts}</TableCell>
              {r.totals.amounts.map((a, j) => (
                <TableCell key={j} className="text-right">
                  {m(a)}
                </TableCell>
              ))}
              <TableCell className="text-right font-semibold">{m(r.totals.total)}</TableCell>
              <TableCell className="text-right">{m(r.totals.imported)}</TableCell>
            </TableRow>
          </TableFooter>
        </Table>
      </div>

      <nav aria-label="Pages" className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
        <span>
          {r.rowCount === 0 ? "No groups" : `Groups ${d.offset + 1} to ${d.offset + r.rows.length} of ${r.rowCount}`}
        </span>
        <span className="flex gap-2">
          {d.offset > 0 && (
            <Button variant="outline" render={<Link href={page(Math.max(0, d.offset - d.pageSize))} />}>
              Previous
            </Button>
          )}
          {r.truncated && (
            <Button variant="outline" render={<Link href={page(d.offset + d.pageSize)} />}>
              Next
            </Button>
          )}
        </span>
      </nav>
    </div>
  );
}
