import Link from "next/link";
import { Suspense } from "react";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getReconciliation } from "@/data/payments";
import { formatWhen } from "@/lib/dates";
import { RunNowDialog } from "./run-now";

export const metadata = { title: "Reconciliation" };

// P-08: the daily three-way comparison of provider, Flowless and ledger.
export default function ReconciliationPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Reconciliation />
    </Suspense>
  );
}

const money = (amount: bigint | null, currency: string, locale: string) => (amount === null ? <span className="text-muted-foreground">n/a</span> : <MoneyText value={{ amountMinor: amount, currency }} locale={locale} />);

async function Reconciliation() {
  const d = await getReconciliation();
  return (
    <>
      <PageHeader
        title="Reconciliation"
        description="Each day the provider's report, our payments and the ledger are compared. A difference becomes a typed exception with an age and an owner until it clears or someone accepts it with a reason. A channel with no provider report shows as not verified."
        actions={d.can.reverse && <RunNowDialog />}
      />
      <h2 className="mb-2 font-semibold">Daily summary</h2>
      <div className="mb-8 overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Day</TableHead>
              <TableHead className="text-right">Provider</TableHead>
              <TableHead className="text-right">Flowless</TableHead>
              <TableHead className="text-right">Ledger</TableHead>
              <TableHead className="text-right">Differences</TableHead>
              <TableHead className="text-right">Open exceptions</TableHead>
              <TableHead>Run</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.summary.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                  No runs in the last two weeks. Run yesterday now, or wait for the scheduled run.
                </TableCell>
              </TableRow>
            ) : (
              d.summary.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="whitespace-nowrap font-medium">{r.day}</TableCell>
                  <TableCell className="text-right">{money(r.providerTotal, d.currency, d.locale)}</TableCell>
                  <TableCell className="text-right">{money(r.flowlessTotal, d.currency, d.locale)}</TableCell>
                  <TableCell className="text-right">{money(r.ledgerTotal, d.currency, d.locale)}</TableCell>
                  <TableCell className="tabular text-right">{r.discrepancies === 0 ? <Badge variant="success">None</Badge> : <Badge variant="destructive">{r.discrepancies}</Badge>}</TableCell>
                  <TableCell className="tabular text-right">
                    {r.openExceptions > 0 ? (
                      <Link href="/exceptions" className="text-primary hover:underline">
                        {r.openExceptions}
                      </Link>
                    ) : (
                      0
                    )}
                  </TableCell>
                  <TableCell>
                    <Link href={`/payments/reconciliation/${r.id}`} className="text-primary hover:underline">
                      Run {r.runNo}
                    </Link>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <h2 className="mb-2 font-semibold">Runs</h2>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Day</TableHead>
              <TableHead>Run</TableHead>
              <TableHead>Started</TableHead>
              <TableHead>Trigger</TableHead>
              <TableHead>Provider sources</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.runs.map((r) => (
              <TableRow key={r.id}>
                <TableCell>{r.day}</TableCell>
                <TableCell>
                  <Link href={`/payments/reconciliation/${r.id}`} className="text-primary hover:underline">
                    Run {r.runNo}
                  </Link>
                </TableCell>
                <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(r.startedAt, d.locale, d.timeZone)}</TableCell>
                <TableCell>{r.trigger === "manual" ? "Run by hand" : "Scheduled"}</TableCell>
                <TableCell className="text-muted-foreground">{Array.isArray(r.providerSources) && r.providerSources.length > 0 ? JSON.stringify(r.providerSources.map((s: { name?: string }) => s.name ?? "")).replace(/[\[\]"]/g, "") : "none"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
