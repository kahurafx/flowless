import { NRW_BALANCE_STATUSES } from "@flowless/shared-types";
import { DownloadIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { NrwStatusBadge } from "@/components/nrw/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getNrwOverview } from "@/data/nrw";
import { flagReasons, coverageNote, formatBalanceVolume, formatCoverage, formatNrwPercent, formatVolume, runAge, statusLabel, windowLabel } from "@/lib/nrw-view";
import { RunNowButton } from "./run-button";

export const metadata = { title: "Non-revenue water" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// R-01, R-02: the latest water balance of each DMA. A figure the data cannot support says so; it is never shown as a precise number.
export default function NrwPage({ searchParams }: PageProps<"/nrw">) {
  return (
    <>
      <PageHeader
        title="Non-revenue water"
        description="Water that entered each DMA and was not billed, from the bulk meters and the bills of the window. Each balance is a saved snapshot of what was known when it was computed. A figure that rests on missing or thin data says so and is never shown as exact."
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Overview searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Overview({ searchParams }: { searchParams: PageProps<"/nrw">["searchParams"] }) {
  const p = await searchParams;
  const d = await getNrwOverview({ status: one(p.status), window: one(p.window) });
  const filtered = d.status !== null || d.window !== null;
  return (
    <div className="grid gap-4">
      {d.canReport && (
        <div className="flex justify-end">
          <Button variant="outline" render={<Link href="/reports?report=nrw.balance_by_dma" />}>
            <DownloadIcon />
            Report and download
          </Button>
        </div>
      )}
      <ListFilters
        filters={[
          { param: "status", label: "All statuses", options: NRW_BALANCE_STATUSES.map((s) => ({ value: s, label: statusLabel(s) })) },
          { param: "window", label: "Latest window", options: d.windows.map((w) => ({ value: w.value, label: windowLabel(w.from, w.to, d.locale) })) },
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card" role="region" aria-label="Water balance by DMA" tabIndex={0}>
        <Table>
          <caption className="sr-only">Latest water balance of each DMA</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">DMA</TableHead>
              <TableHead scope="col">Window</TableHead>
              <TableHead scope="col" className="text-right">Net input</TableHead>
              <TableHead scope="col" className="text-right">Billed (actual, estimated, assumed)</TableHead>
              <TableHead scope="col" className="text-right">NRW volume</TableHead>
              <TableHead scope="col" className="text-right">NRW</TableHead>
              <TableHead scope="col" className="text-right">Coverage</TableHead>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col">Computed</TableHead>
              {d.canRun && <TableHead scope="col"><span className="sr-only">Actions</span></TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.rows.length === 0 && d.notComputed.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={d.canRun ? 10 : 9} className="h-24 text-center text-muted-foreground">
                  {filtered ? "No balance matches." : "No DMA has a balance yet. The scheduled job computes them, or open a DMA and run it."}
                </TableCell>
              </TableRow>
            ) : (
              d.rows.map((b) => {
                const reasons = flagReasons(b.flags);
                return (
                  <TableRow key={b.id}>
                    <TableCell>
                      <Link href={`/nrw/${b.dmaId}`} className="font-medium text-primary hover:underline">
                        {b.dmaName}
                      </Link>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-sm">{windowLabel(b.windowFrom, b.windowTo, d.locale)}</TableCell>
                    <TableCell className="text-right tabular whitespace-nowrap">{formatBalanceVolume(b.netInput, d.locale)}</TableCell>
                    <TableCell className="text-right tabular text-sm whitespace-nowrap">
                      <span className="block">{formatBalanceVolume(b.billedMeteredActual, d.locale)}</span>
                      <span className="block text-muted-foreground">{formatBalanceVolume(b.billedEstimated, d.locale)} est.</span>
                      <span className="block text-muted-foreground">{formatBalanceVolume(b.billedAssumed, d.locale)} assumed</span>
                    </TableCell>
                    <TableCell className="text-right tabular whitespace-nowrap">{b.nrwVolume === null ? <span className="text-muted-foreground">n/a</span> : formatVolume(b.nrwVolume, d.locale)}</TableCell>
                    <TableCell className="text-right tabular whitespace-nowrap font-medium">{formatNrwPercent(b.nrwPercent, b.status, d.locale)}</TableCell>
                    <TableCell className="text-right tabular whitespace-nowrap">
                      {formatCoverage(b.coverageShare, d.locale)}
                      <span className="block text-muted-foreground">{coverageNote(b, d.locale)}</span>
                    </TableCell>
                    <TableCell className="min-w-56">
                      <NrwStatusBadge status={b.status} />
                      {reasons.length > 0 && (
                        <ul className="mt-1 list-disc pl-4 text-xs text-muted-foreground">
                          {reasons.slice(0, 3).map((r) => (
                            <li key={r}>{r}</li>
                          ))}
                          {reasons.length > 3 && <li>and {reasons.length - 3} more on the DMA page</li>}
                        </ul>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-sm text-muted-foreground">{runAge(b.computedAt, d.now, d.timeZone).label}</TableCell>
                    {d.canRun && (
                      <TableCell>
                        <RunNowButton dmaId={b.dmaId} dmaName={b.dmaName} />
                      </TableCell>
                    )}
                  </TableRow>
                );
              })
            )}
            {d.notComputed.map((a) => (
              <TableRow key={a.id}>
                <TableCell>
                  <Link href={`/nrw/${a.id}`} className="font-medium text-primary hover:underline">
                    {a.name}
                  </Link>
                  <span className="block text-xs text-muted-foreground">{a.code}</span>
                </TableCell>
                <TableCell colSpan={7} className="text-sm text-muted-foreground">
                  No balance has been computed for this DMA yet.
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">Never</TableCell>
                {d.canRun && (
                  <TableCell>
                    <RunNowButton dmaId={a.id} dmaName={a.name} />
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
