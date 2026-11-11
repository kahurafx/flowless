import { Suspense } from "react";
import { ComparisonBadge } from "@/components/migration/badges";
import { DownloadButton } from "@/components/migration/download-button";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getParallelRun, getReplay } from "@/data/migration";
import { COMPARISON_LABELS, REPLAY_STATUS_LABELS, REPLAY_STATUS_TONES, formatBp, reasonLabel, type ComparisonStatusKey } from "@/lib/migration-view";
import { parallelRunCsvAction } from "../actions";
import { PeriodPicker, ToleranceForm } from "./controls";

export const metadata = { title: "Parallel run" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// Q-10, NF-61: legacy figures against Flowless for one month, and the imported invoices priced again by the engine.
export default function ParallelRunPage({ searchParams }: PageProps<"/migration/parallel-run">) {
  return (
    <>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <ParallelRun searchParams={searchParams} />
      </Suspense>
      <Suspense fallback={<Skeleton className="mt-8 h-64" />}>
        <Replay />
      </Suspense>
    </>
  );
}

async function ParallelRun({ searchParams }: { searchParams: PageProps<"/migration/parallel-run">["searchParams"] }) {
  const params = await searchParams;
  const d = await getParallelRun({ period: one(params.period), batchId: one(params.batch) });
  const r = d.report;
  const money = (n: bigint | null) => (n === null ? <span className="text-muted-foreground">n/a</span> : <MoneyText value={{ amountMinor: n, currency: d.currency }} locale={d.locale} />);
  const differing = r?.rows.filter((row) => row.billing.status !== "matched" || (row.closing && row.closing.status !== "matched")) ?? [];
  return (
    <>
      <PageHeader
        title="Parallel run"
        description="The legacy system keeps running next to Flowless. Import its figures for a month (the comparison file, entity Parallel-run comparison), then compare the last cycle's billing and the closing balance, account by account. The report is worked out on each view and writes nothing."
        actions={d.period && <DownloadButton label="Report (CSV)" load={parallelRunCsvAction.bind(null, { period: d.period })} />}
      />
      {d.periods.length === 0 ? (
        <p className="rounded-lg bg-muted p-4 text-sm">No comparison file has been imported yet. Upload the legacy figures as a batch with the Parallel-run comparison table (see the templates).</p>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <PeriodPicker periods={d.periods} value={d.period} />
          </div>
          {r && !r.billingLicensed && <p className="rounded-lg bg-muted p-4 text-sm">Billing is not licensed, so there is nothing to compare with.</p>}
          {r && r.billingLicensed && (
            <>
              <ul className="mb-4 flex flex-wrap gap-2" aria-label="Summary">
                <li className="rounded-lg border bg-card px-3 py-1.5 text-sm">
                  Accounts <span className="tabular text-muted-foreground">{r.counts.accounts.legacy} in the legacy file, {r.counts.accounts.flowless} billed in Flowless</span>
                </li>
                <li className="rounded-lg border bg-card px-3 py-1.5 text-sm">
                  Billed, legacy {money(r.summary.legacyBilled)} · Flowless {money(r.summary.flowlessBilled)} · net difference {money(r.summary.netDifference)}
                </li>
                <li className="rounded-lg border bg-card px-3 py-1.5 text-sm">
                  Invoices <span className="tabular text-muted-foreground">{r.counts.invoices.legacy ?? "n/a"} / {r.counts.invoices.flowless}</span> · Payments <span className="tabular text-muted-foreground">{r.counts.payments.legacy ?? "n/a"} / {r.counts.payments.flowless}</span> · Readings <span className="tabular text-muted-foreground">{r.counts.readings.legacy ?? "n/a"} / {r.counts.readings.flowless}</span>
                  {!r.meteringLicensed && " (Metering is not licensed: reading counts are zero)"}
                </li>
              </ul>
              <ul className="mb-4 flex flex-wrap gap-2" aria-label="Billing by status">
                {(Object.keys(COMPARISON_LABELS) as ComparisonStatusKey[]).map((k) => (
                  <li key={k} className="rounded-lg border bg-card px-3 py-1.5 text-sm">
                    {COMPARISON_LABELS[k]} <span className="tabular text-muted-foreground">{r.summary.billing[k]}</span>
                  </li>
                ))}
                {Object.entries(r.summary.reasons).map(([reason, n]) => (
                  <li key={reason} className="rounded-lg bg-muted px-3 py-1.5 text-sm">
                    {reasonLabel(reason)} <span className="tabular text-muted-foreground">{n}</span>
                  </li>
                ))}
              </ul>
              <h2 className="mb-2 text-base font-semibold">
                Differences <span className="tabular text-muted-foreground">{differing.length}</span>
              </h2>
              <div className="overflow-x-auto rounded-xl border bg-card">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead>Account</TableHead>
                      <TableHead className="text-right">Units, legacy / Flowless</TableHead>
                      <TableHead className="text-right">Billed, legacy</TableHead>
                      <TableHead className="text-right">Billed, Flowless</TableHead>
                      <TableHead className="text-right">Difference</TableHead>
                      <TableHead>Billing</TableHead>
                      <TableHead>Reason</TableHead>
                      <TableHead className="text-right">Closing, legacy / Flowless</TableHead>
                      <TableHead>Closing</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {differing.length === 0 ? (
                      <TableRow className="hover:bg-transparent">
                        <TableCell colSpan={9} className="h-24 text-center text-muted-foreground">
                          Every account matches for {r.period}.
                        </TableCell>
                      </TableRow>
                    ) : (
                      differing.slice(0, 300).map((row) => (
                        <TableRow key={row.legacyId}>
                          <TableCell>
                            <span className="font-medium">{row.accountNumber ?? `legacy ${row.legacyId}`}</span>
                            <span className="block text-xs text-muted-foreground">{row.customerName ?? ""}</span>
                          </TableCell>
                          <TableCell className="tabular text-right">
                            {row.billing.legacyUnits ?? "n/a"} / {row.billing.flowlessUnits ?? "n/a"}
                          </TableCell>
                          <TableCell className="text-right">{money(row.billing.legacyBilled)}</TableCell>
                          <TableCell className="text-right">{money(row.billing.flowlessBilled)}</TableCell>
                          <TableCell className="text-right">
                            {money(row.billing.difference)}
                            {row.billing.percentBp !== null && <span className="block text-xs text-muted-foreground">{formatBp(row.billing.percentBp)}</span>}
                          </TableCell>
                          <TableCell>
                            <ComparisonBadge status={row.billing.status} />
                          </TableCell>
                          <TableCell className="max-w-48 text-muted-foreground">{reasonLabel(row.billing.reason)}</TableCell>
                          <TableCell className="text-right">{row.closing ? <>{money(row.closing.legacy)} / {money(row.closing.flowless)}</> : <span className="text-muted-foreground">n/a</span>}</TableCell>
                          <TableCell>{row.closing ? <ComparisonBadge status={row.closing.status} /> : null}</TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
              {differing.length > 300 && <p className="mt-2 text-sm text-muted-foreground">The first 300 of {differing.length} are shown; the CSV has every account.</p>}
            </>
          )}
        </>
      )}
      <section className="mt-8" aria-label="Tolerance">
        <h2 className="mb-2 text-base font-semibold">Tolerance</h2>
        {d.tolerance ? (
          <ToleranceForm key={d.tolerance.version} version={d.tolerance.version} value={d.tolerance.value} />
        ) : (
          <p className="text-sm text-muted-foreground">
            {r ? `In force: ${r.tolerance.toleranceMinor} minor units or ${formatBp(r.tolerance.toleranceBp)} of the legacy figure; rounding up to ${r.tolerance.roundingMinor}. ` : ""}Changing it needs permission to manage settings.
          </p>
        )}
      </section>
    </>
  );
}

async function Replay() {
  const d = await getReplay();
  const s = d.report.summary;
  if (!d.report.billingLicensed) return null;
  return (
    <section className="mt-8" aria-label="Replay verification">
      <h2 className="text-base font-semibold">Replay verification</h2>
      <p className="mb-3 max-w-prose text-sm text-muted-foreground">Every imported invoice priced again with the billing engine and the tariff versions it cites, compared with what the legacy system charged. Lines that cannot be priced again are carried at the legacy amount and said so, never hidden.</p>
      <ul className="mb-4 flex flex-wrap gap-2">
        <li className="rounded-lg border bg-card px-3 py-1.5 text-sm">
          Invoices <span className="tabular text-muted-foreground">{s.invoices}</span>
        </li>
        <li className="rounded-lg border bg-card px-3 py-1.5 text-sm">
          Reproduced <span className="tabular text-muted-foreground">{s.reproduced}</span>
        </li>
        <li className="rounded-lg border bg-card px-3 py-1.5 text-sm">
          Differ <span className="tabular text-muted-foreground">{s.differs}</span>
        </li>
        <li className="rounded-lg border bg-card px-3 py-1.5 text-sm">
          Not replayable <span className="tabular text-muted-foreground">{s.notReplayable}</span>
        </li>
        {s.differsWithUnconfirmedBands > 0 && (
          <li>
            <Badge variant="warning">{s.differsWithUnconfirmedBands} differ with units above 300 a month (OQ-1)</Badge>
          </li>
        )}
      </ul>
      {s.differsWithUnconfirmedBands > 0 && <p className="mb-3 text-sm text-muted-foreground">OQ-1: the tariff bands above 300 units a month are not confirmed. Nothing here assumes them, so a difference on a high-use invoice may only mean the bands are not known yet. It is still counted as a difference.</p>}
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Invoice</TableHead>
              <TableHead>Account</TableHead>
              <TableHead>Issued</TableHead>
              <TableHead className="text-right">Legacy</TableHead>
              <TableHead className="text-right">Recomputed</TableHead>
              <TableHead className="text-right">Difference</TableHead>
              <TableHead>Result</TableHead>
              <TableHead>Why</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.report.invoices.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={8} className="h-24 text-center text-muted-foreground">
                  {s.invoices === 0 ? "No imported invoices." : "Every imported invoice is reproduced."}
                </TableCell>
              </TableRow>
            ) : (
              d.report.invoices.map((inv) => (
                <TableRow key={inv.documentId}>
                  <TableCell>
                    {inv.number}
                    {inv.legacyInvoiceId && <span className="block text-xs text-muted-foreground">legacy {inv.legacyInvoiceId}</span>}
                  </TableCell>
                  <TableCell>{inv.accountNumber ?? "—"}</TableCell>
                  <TableCell className="whitespace-nowrap">{inv.issuedOn}</TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: inv.legacyTotal, currency: d.currency }} locale={d.locale} />
                  </TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: inv.recomputedTotal, currency: d.currency }} locale={d.locale} />
                  </TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: inv.difference, currency: d.currency }} locale={d.locale} />
                  </TableCell>
                  <TableCell>
                    <Badge variant={REPLAY_STATUS_TONES[inv.status] ?? "outline"}>{REPLAY_STATUS_LABELS[inv.status] ?? inv.status}</Badge>
                    {inv.unconfirmedBands && <Badge variant="warning" className="ml-1">OQ-1</Badge>}
                  </TableCell>
                  <TableCell className="max-w-sm text-xs text-muted-foreground">
                    {inv.lines
                      .filter((l) => l.note)
                      .map((l) => l.note)
                      .join("; ")}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {s.differs + s.notReplayable > d.report.invoices.length && <p className="mt-2 text-sm text-muted-foreground">The first {d.report.invoices.length} are shown.</p>}
    </section>
  );
}
