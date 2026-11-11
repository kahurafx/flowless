import Link from "next/link";
import { Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { DownloadButton } from "@/components/migration/download-button";
import { ReconStatusBadge } from "@/components/migration/badges";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getReconciliation } from "@/data/migration";
import { RECON_STATUS_LABELS, reconStatusOptions, type ReconciliationStatusKey } from "@/lib/migration-view";
import { readinessCsvAction } from "../actions";
import { AcceptVarianceDialog, ReverseVarianceDialog, SignOffDialog } from "./variance-dialogs";

export const metadata = { title: "Cutover reconciliation" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);
const SHOWN = 300;

// Q-06 to Q-08: per account, the imported ledger against the legacy closing balance, and where the cutover stands.
export default function ReconciliationPage({ searchParams }: PageProps<"/migration/reconciliation">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Reconciliation searchParams={searchParams} />
    </Suspense>
  );
}

async function Reconciliation({ searchParams }: { searchParams: PageProps<"/migration/reconciliation">["searchParams"] }) {
  const params = await searchParams;
  const d = await getReconciliation({ batchId: one(params.batch), status: one(params.status) });
  const r = d.readiness;
  const money = (n: bigint | null) => (n === null ? <span className="text-muted-foreground">n/a</span> : <MoneyText value={{ amountMinor: n, currency: d.currency }} locale={d.locale} />);
  return (
    <>
      <PageHeader
        title="Cutover reconciliation"
        description="For each imported account: opening balance plus invoices, less payments, plus adjustments (and any accepted variance) must equal the legacy closing balance. A difference is closed only by fixing the data or by accepting it, with a reason, as an explicit line. This is worked out again on every view and writes nothing."
        actions={
          <>
            <DownloadButton label="Readiness (CSV)" load={readinessCsvAction.bind(null, d.batchId ?? "")} />
            {d.can.run && d.signable.length > 0 && <SignOffDialog accountIds={d.signable} {...(d.batchId ? { batchId: d.batchId } : {})} unreconciled={r.unreconciled} />}
          </>
        }
      />
      {!d.billingLicensed ? (
        <p className="rounded-lg bg-muted p-4 text-sm">Billing is not licensed, so there is no ledger to reconcile.</p>
      ) : (
        <>
          <ul className="mb-4 flex flex-wrap gap-2" aria-label="Where the cutover stands">
            <li className="rounded-lg border bg-card px-3 py-1.5 text-sm">
              Accounts <span className="tabular text-muted-foreground">{r.accounts}</span>
            </li>
            {(Object.keys(RECON_STATUS_LABELS) as ReconciliationStatusKey[]).map((k) => (
              <li key={k} className="rounded-lg border bg-card px-3 py-1.5 text-sm">
                {RECON_STATUS_LABELS[k]} <span className="tabular text-muted-foreground">{d.counts[k]}</span>
              </li>
            ))}
            <li className="rounded-lg border bg-card px-3 py-1.5 text-sm">
              Held for no baseline{" "}
              <Link href="/migration/baseline" className="tabular text-primary hover:underline">
                {r.noBaselineHeld}
              </Link>
            </li>
            <li className="rounded-lg border bg-card px-3 py-1.5 text-sm">
              Adjustments with unknown reason <span className="tabular text-muted-foreground">{r.unknownReasonAdjustments}</span>
            </li>
            <li className="rounded-lg border bg-card px-3 py-1.5 text-sm">
              Signed off <span className="tabular text-muted-foreground">{r.signedOff}</span>
            </li>
            <li>{r.readyForGoLive ? <Badge variant="success">Ready for go-live</Badge> : <Badge variant="warning">Not ready for go-live</Badge>}</li>
          </ul>
          <ListFilters
            filters={[
              { param: "batch", label: "All imported accounts", options: d.batches.map((b) => ({ value: b.id, label: b.name })) },
              { param: "status", label: "Any status", options: reconStatusOptions },
            ]}
          />
          <div className="overflow-x-auto rounded-xl border bg-card">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Account</TableHead>
                  <TableHead className="text-right">Opening</TableHead>
                  <TableHead className="text-right">Invoices</TableHead>
                  <TableHead className="text-right">Payments</TableHead>
                  <TableHead className="text-right">Adjustments</TableHead>
                  <TableHead className="text-right">Accepted</TableHead>
                  <TableHead className="text-right">Computed</TableHead>
                  <TableHead className="text-right">Legacy closing</TableHead>
                  <TableHead className="text-right">Difference</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {d.rows.length === 0 ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={11} className="h-24 text-center text-muted-foreground">
                      No imported accounts match.
                    </TableCell>
                  </TableRow>
                ) : (
                  d.rows.slice(0, SHOWN).map((row) => {
                    const live = row.acceptances.filter((a) => !a.reversed);
                    return (
                      <TableRow key={row.accountId}>
                        <TableCell>
                          {row.accountNumber ? (
                            <Link href={`/accounts/${encodeURIComponent(row.accountNumber)}`} className="font-medium text-primary hover:underline">
                              {row.accountNumber}
                            </Link>
                          ) : (
                            "—"
                          )}
                          <span className="block text-xs text-muted-foreground">
                            {row.customerName ?? ""} {row.legacyId ? `(legacy ${row.legacyId})` : ""}
                          </span>
                          {row.problem && <span className="block max-w-xs text-xs text-warning">{row.problem}</span>}
                          {live.map((a) => (
                            <span key={a.id} className="block max-w-xs text-xs text-muted-foreground">
                              Accepted by {d.people[a.acceptedByUserId] ?? "a colleague"}: {a.reason}
                            </span>
                          ))}
                          {row.noBaselineHeld && <span className="block text-xs text-warning">Held: no baseline reading</span>}
                          {row.signedOff && <span className="block text-xs text-success">Signed off</span>}
                        </TableCell>
                        <TableCell className="text-right">{money(row.opening)}</TableCell>
                        <TableCell className="text-right">{money(row.invoices)}</TableCell>
                        <TableCell className="text-right">{money(row.payments)}</TableCell>
                        <TableCell className="text-right">{money(row.adjustments)}</TableCell>
                        <TableCell className="text-right">{money(row.variances)}</TableCell>
                        <TableCell className="text-right">{money(row.computedClosing)}</TableCell>
                        <TableCell className="text-right">{money(row.legacyClosing)}</TableCell>
                        <TableCell className="text-right">{money(row.difference)}</TableCell>
                        <TableCell>
                          <ReconStatusBadge status={row.status} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          {d.can.acceptVariance && row.status === "variance" && row.difference !== null && row.legacyClosing !== null && row.accountNumber && (
                            <AcceptVarianceDialog accountId={row.accountId} accountNumber={row.accountNumber} computed={row.computedClosing} legacy={row.legacyClosing} difference={row.difference} currency={d.currency} locale={d.locale} />
                          )}
                          {d.can.acceptVariance && live.map((a) => <ReverseVarianceDialog key={a.id} varianceId={a.id} accountNumber={row.accountNumber ?? row.legacyId ?? ""} />)}
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>
          {d.rows.length > SHOWN && <p className="mt-2 text-sm text-muted-foreground">The first {SHOWN} of {d.rows.length} are shown. Filter by status or batch, or download the readiness CSV for every account.</p>}
          {!d.can.acceptVariance && <p className="mt-2 text-xs text-muted-foreground">Accepting or reversing a variance needs the permission to accept a legacy variance (owner and admin).</p>}
        </>
      )}
    </>
  );
}
