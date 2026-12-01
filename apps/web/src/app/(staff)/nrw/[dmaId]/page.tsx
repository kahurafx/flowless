import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { LossStatusBadge, NrwStatusBadge } from "@/components/nrw/badges";
import { TrendChart } from "@/components/nrw/trend-chart";
import { PageHeader } from "@/components/shell/page-header";
import { AgeBadge, exceptionTypeLabel } from "@/components/status-badges";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getDmaPage, type DmaPage } from "@/data/nrw";
import { formatWhen } from "@/lib/dates";
import {
  bulkMetersOf,
  componentTotals,
  detailFacts,
  directionLabel,
  flagReasons,
  formatBalanceVolume,
  formatCoverage,
  formatNrwPercent,
  formatVolume,
  inputNotesOf,
  lossLabel,
  meterFlagLabel,
  missingInputReason,
  NRW_STATUS_MEANINGS,
  runAge,
  trendPoints,
  windowLabel,
  type ComponentView,
} from "@/lib/nrw-view";
import { exceptionAge, type ExceptionType } from "@flowless/shared-types";
import { RunNowButton } from "../run-button";

export const metadata = { title: "Water balance" };

export default function DmaPageRoute({ params }: PageProps<"/nrw/[dmaId]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/nrw" />}>
        <ArrowLeftIcon />
        Non-revenue water
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Dma params={params} />
      </Suspense>
    </>
  );
}

async function Dma({ params }: { params: PageProps<"/nrw/[dmaId]">["params"] }) {
  const { dmaId } = await params;
  const d = await getDmaPage(dmaId);
  const b = d.latest;
  return (
    <>
      <PageHeader
        eyebrow="DMA water balance"
        title={d.dma.name}
        description={
          b ? (
            <>
              Window {windowLabel(b.windowFrom, b.windowTo, d.locale)}. Computed {formatWhen(b.computedAt, d.locale, d.timeZone)} ({runAge(b.computedAt, d.now, d.timeZone).label.toLowerCase()}), {b.trigger === "schedule" ? "by the schedule" : "on request"}.
              Saved as it was: recomputing with changed inputs adds a new balance and keeps this one.
            </>
          ) : (
            "No balance has been computed for this DMA yet."
          )
        }
        actions={d.canRun && !d.dma.archived ? <RunNowButton dmaId={d.dma.id} dmaName={d.dma.name} variant={b ? "outline" : "default"} /> : undefined}
      />
      {b ? <Latest d={d} b={b} /> : <p className="rounded-xl border bg-card p-6 text-sm text-muted-foreground">Nothing to show until a balance is computed. It needs an installed inlet meter with readings and a billing run for the window.</p>}
      <History d={d} />
      <Exceptions d={d} />
    </>
  );
}

type Latest = NonNullable<DmaPage["latest"]>;

function Row({ label, value, note, strong }: { label: string; value: React.ReactNode; note?: React.ReactNode; strong?: boolean }) {
  return (
    <TableRow className={strong ? "bg-muted/40" : undefined}>
      <TableHead scope="row" className="font-normal text-foreground">
        <span className={strong ? "font-semibold" : undefined}>{label}</span>
        {note && <span className="block text-xs font-normal text-muted-foreground">{note}</span>}
      </TableHead>
      <TableCell className={`text-right tabular whitespace-nowrap ${strong ? "font-semibold" : ""}`}>{value}</TableCell>
    </TableRow>
  );
}

function Latest({ d, b }: { d: DmaPage; b: Latest }) {
  const v = (x: string | null) => formatBalanceVolume(x, d.locale);
  const noInput = missingInputReason(b.flags, "systemInput");
  const noBilled = missingInputReason(b.flags, "billed");
  const reasons = flagReasons(b.flags);
  const components = b.components as ComponentView[];
  const totals = componentTotals(components);
  const notes = inputNotesOf(b.inputs);
  const meters = bulkMetersOf(b.inputs);
  return (
    <div className="grid gap-6">
      <section aria-labelledby="status-h" className="grid gap-2 rounded-xl border bg-card p-4">
        <h2 id="status-h" className="flex flex-wrap items-center gap-2 text-lg font-semibold">
          Status <NrwStatusBadge status={b.status} />
        </h2>
        <p className="text-sm text-muted-foreground">{NRW_STATUS_MEANINGS[b.status]}</p>
        {reasons.length > 0 && (
          <ul className="list-disc pl-5 text-sm">
            {reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="balance-h" className="grid gap-2">
        <h2 id="balance-h" className="text-lg font-semibold">Water balance</h2>
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <caption className="sr-only">Water balance of {d.dma.name}</caption>
            <TableBody>
              <Row label="System input at inlets" value={v(b.systemInputInlet)} note={noInput} />
              <Row label="Less water leaving at outlets" value={v(b.systemInputOutlet)} />
              <Row label="Net system input" value={v(b.netInput)} strong />
              <Row label="Billed, from actual readings" value={v(b.billedMeteredActual)} note={noBilled} />
              <Row label="Billed, estimated" value={v(b.billedEstimated)} />
              <Row label="Assumed, accounts with no meter" value={v(b.billedAssumed)} note="From the organization's assumed consumption per category." />
              <Row label="Authorised consumption" value={v(b.billedAuthorisedTotal)} strong />
              <Row
                label="Non-revenue water"
                value={b.nrwVolume === null ? <span className="font-normal text-muted-foreground">n/a, the balance is incomplete</span> : v(b.nrwVolume)}
                note="Net input less authorised consumption. A negative figure is shown as it is."
                strong
              />
              <Row label="NRW as a percent of net input" value={formatNrwPercent(b.nrwPercent, b.status, d.locale)} note={b.status === "low_coverage" ? "Rounded because coverage is low." : undefined} />
              <Row
                label={b.coverageCountsAssumed ? "Coverage (actual bill or assumed)" : "Billing coverage (actual bills only, older run)"}
                value={formatCoverage(b.coverageShare, d.locale)}
                note={b.flags.includes("billing_unlicensed") ? noBilled : `${b.accountsWithActualSpan} of ${b.accountsTotal} accounts have an actual bill for the whole window${b.coverageCountsAssumed && b.accountsAssumed ? `; ${b.accountsAssumed} more have an assumed consumption` : b.accountsAssumed ? `; ${b.accountsAssumed} are assumed (not counted in this older run)` : ""}. ${b.coverageCountsAssumed ? `Actual bills alone: ${formatCoverage(b.actualShare, d.locale)}. ` : ""}The minimum is ${notes.minimumShare === null ? "not recorded" : formatCoverage(String(notes.minimumShare), d.locale)}.${b.flags.includes("assumption_heavy") ? ` Assumed consumption is more than ${notes.assumptionHeavyShare === null ? "the configured" : formatCoverage(String(notes.assumptionHeavyShare), d.locale)} of the billed volume.` : ""}`}
              />
            </TableBody>
          </Table>
        </div>
      </section>

      <section aria-labelledby="losses-h" className="grid gap-2">
        <h2 id="losses-h" className="text-lg font-semibold">Where the loss is</h2>
        {!b.componentsComputed ? (
          <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">This balance was computed before the loss breakdown existed. Run it again for the window to get one.</p>
        ) : (
          <>
            <div className="overflow-x-auto rounded-xl border bg-card" role="region" aria-label="Loss components" tabIndex={0}>
              <Table>
                <caption className="sr-only">Apparent and real losses of {d.dma.name}</caption>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead scope="col">Component</TableHead>
                    <TableHead scope="col">Kind</TableHead>
                    <TableHead scope="col" className="text-right">Volume</TableHead>
                    <TableHead scope="col">How it was got</TableHead>
                    <TableHead scope="col">Source and notes</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {components.map((c) => {
                    const facts = detailFacts(c.detail);
                    return (
                      <TableRow key={c.code}>
                        <TableCell className="font-medium">{lossLabel(c.code)}</TableCell>
                        <TableCell className="text-sm">{c.category === "real" ? "Real loss" : "Apparent loss"}</TableCell>
                        <TableCell className="text-right tabular whitespace-nowrap">{c.volume === null ? <span className="text-muted-foreground">Unavailable</span> : v(c.volume)}</TableCell>
                        <TableCell>
                          <LossStatusBadge status={c.status} />
                        </TableCell>
                        <TableCell className="min-w-64 text-sm">
                          {c.source}
                          {facts.length > 0 && (
                            <ul className="mt-1 list-disc pl-4 text-xs text-muted-foreground">
                              {facts.map((f) => (
                                <li key={f}>{f}</li>
                              ))}
                            </ul>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
            <p className="text-sm text-muted-foreground">
              Apparent losses counted: {totals.apparent === null ? "none have data" : v(totals.apparent)}
              {totals.apparentUnavailable.length > 0 && ` (no data for ${totals.apparentUnavailable.map((c) => lossLabel(c).toLowerCase()).join(", ")}, not counted as zero)`}. Real losses are what is left of the NRW volume after the apparent losses that have data; they are an estimate.
            </p>
          </>
        )}
      </section>

      <section aria-labelledby="meters-h" className="grid gap-2">
        <h2 id="meters-h" className="text-lg font-semibold">Bulk meters used</h2>
        {meters.length === 0 ? (
          <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">No bulk meter is registered for this DMA.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border bg-card">
            <Table>
              <caption className="sr-only">Bulk meters of {d.dma.name}</caption>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead scope="col">Meter</TableHead>
                  <TableHead scope="col">Direction</TableHead>
                  <TableHead scope="col" className="text-right">Volume in window</TableHead>
                  <TableHead scope="col" className="text-right">Days covered</TableHead>
                  <TableHead scope="col">Flags</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {meters.map((m) => (
                  <TableRow key={`${m.serial}-${m.direction}`}>
                    <TableCell className="font-medium">{m.serial}</TableCell>
                    <TableCell>{directionLabel(m.direction)}</TableCell>
                    <TableCell className="text-right tabular">{m.volume === null ? <span className="text-muted-foreground">No reading in window</span> : formatVolume(String(m.volume), d.locale)}</TableCell>
                    <TableCell className="text-right tabular">{m.coveredDays ?? "n/a"}</TableCell>
                    <TableCell>
                      {m.flags.length === 0 ? <span className="text-muted-foreground">None</span> : <span className="flex flex-wrap gap-1">{m.flags.map((f) => <Badge key={f} variant="warning">{meterFlagLabel(f)}</Badge>)}</span>}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {(notes.ambiguousCases > 0 || notes.unknownAssumedCodes.length > 0) && (
          <ul className="list-disc pl-5 text-sm text-muted-foreground">
            {notes.ambiguousCases > 0 && <li>{notes.ambiguousCases} revenue-protection case{notes.ambiguousCases === 1 ? "" : "s"} could not be placed in one DMA and {notes.ambiguousCases === 1 ? "is" : "are"} left out of unauthorised consumption.</li>}
            {notes.unknownAssumedCodes.length > 0 && <li>Assumed consumption is set for categories that do not exist: {notes.unknownAssumedCodes.join(", ")}. Fix them in the NRW settings.</li>}
          </ul>
        )}
      </section>
    </div>
  );
}

function History({ d }: { d: DmaPage }) {
  if (d.history.length === 0) return null;
  const points = trendPoints(d.history);
  return (
    <section aria-labelledby="trend-h" className="mt-6 grid gap-3">
      <h2 id="trend-h" className="text-lg font-semibold">Trend</h2>
      {points.length > 1 && <TrendChart points={points} locale={d.locale} />}
      <div className="overflow-x-auto rounded-xl border bg-card" role="region" aria-label="Balance history" tabIndex={0}>
        <Table>
          <caption className="sr-only">One balance for each window, newest first</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Window</TableHead>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col" className="text-right">Net input</TableHead>
              <TableHead scope="col" className="text-right">NRW volume</TableHead>
              <TableHead scope="col" className="text-right">NRW</TableHead>
              <TableHead scope="col" className="text-right">Apparent</TableHead>
              <TableHead scope="col" className="text-right">Real</TableHead>
              <TableHead scope="col">Computed</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.history.map((h) => (
              <TableRow key={h.id}>
                <TableCell className="whitespace-nowrap text-sm">{windowLabel(h.windowFrom, h.windowTo, d.locale)}</TableCell>
                <TableCell>
                  <NrwStatusBadge status={h.status} />
                </TableCell>
                <TableCell className="text-right tabular whitespace-nowrap">{formatBalanceVolume(h.netInput, d.locale)}</TableCell>
                <TableCell className="text-right tabular whitespace-nowrap">{formatVolume(h.nrwVolume, d.locale)}</TableCell>
                <TableCell className="text-right tabular whitespace-nowrap font-medium">{formatNrwPercent(h.nrwPercent, h.status, d.locale)}</TableCell>
                <TableCell className="text-right tabular whitespace-nowrap">{formatVolume(h.apparentVolume, d.locale)}</TableCell>
                <TableCell className="text-right tabular whitespace-nowrap">{formatVolume(h.realVolume, d.locale)}</TableCell>
                <TableCell className="whitespace-nowrap text-sm text-muted-foreground">{formatWhen(h.computedAt, d.locale, d.timeZone, "date")}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}

function Exceptions({ d }: { d: DmaPage }) {
  if (d.exceptions === null) return null;
  return (
    <section aria-labelledby="exc-h" className="mt-6 grid gap-2">
      <h2 id="exc-h" className="text-lg font-semibold">Open exceptions</h2>
      {d.exceptions.length === 0 ? (
        <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">Nothing is open for this DMA.</p>
      ) : (
        <ul className="grid gap-2">
          {d.exceptions.map((e) => {
            const age = exceptionAge(e.raisedAt, d.now, d.timeZone);
            return (
              <li key={e.id} className="flex flex-wrap items-start justify-between gap-2 rounded-xl border bg-card p-4">
                <div className="min-w-0">
                  <Link href={`/exceptions/queue?type=${e.type}`} className="font-medium text-primary hover:underline">
                    {e.title}
                  </Link>
                  <p className="text-xs text-muted-foreground">{exceptionTypeLabel[e.type as ExceptionType]}. {e.owner ? `Owner: ${e.owner}` : "Waiting in the team queue"}.</p>
                  <p className="mt-1 text-sm text-muted-foreground">{e.detail}</p>
                </div>
                <AgeBadge days={age.days} bucket={age.bucket} />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
