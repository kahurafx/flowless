import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { MoneyText } from "@/components/money-text";
import { ReconciliationKindBadge } from "@/components/payments/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getReconciliationRun } from "@/data/payments";
import { PAYMENT_CHANNEL_LABELS, RECONCILIATION_KIND_LABELS, ageText, isAcceptableKind } from "@/lib/payments-view";
import { AcceptDialog } from "./accept-dialog";

export const metadata = { title: "Reconciliation run" };

export default function RunRoute({ params, searchParams }: PageProps<"/payments/reconciliation/[runId]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/payments/reconciliation" />}>
        <ArrowLeftIcon />
        Reconciliation
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Run params={params} searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Run({ params, searchParams }: { params: PageProps<"/payments/reconciliation/[runId]">["params"]; searchParams: PageProps<"/payments/reconciliation/[runId]">["searchParams"] }) {
  const { runId } = await params;
  const { problems } = await searchParams;
  const d = await getReconciliationRun(runId, problems === "1");
  const counts = (d.run.summary as { counts?: Record<string, number> }).counts ?? {};
  const money = (a: bigint | null) => (a === null ? "—" : <MoneyText value={{ amountMinor: a, currency: d.currency }} locale={d.locale} />);
  return (
    <>
      <PageHeader
        eyebrow={`Run ${d.run.runNo}`}
        title={d.run.day}
        description={
          <span className="tabular">
            Provider {money(d.run.providerTotal)} · Flowless {money(d.run.flowlessTotal)} · Ledger {money(d.run.ledgerTotal)}
          </span>
        }
        actions={
          <Button variant="outline" render={<Link href={d.problemsOnly ? "?" : "?problems=1"} />}>
            {d.problemsOnly ? "Show all items" : "Problems only"}
          </Button>
        }
      />
      <ul className="mb-4 flex flex-wrap gap-2" aria-label="Items by kind">
        {Object.entries(counts).map(([k, n]) => (
          <li key={k} className="rounded-lg border bg-card px-3 py-1.5 text-sm">
            {RECONCILIATION_KIND_LABELS[k as keyof typeof RECONCILIATION_KIND_LABELS] ?? k} <span className="tabular text-muted-foreground">{n}</span>
          </li>
        ))}
      </ul>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Result</TableHead>
              <TableHead>Payment</TableHead>
              <TableHead className="text-right">Provider</TableHead>
              <TableHead className="text-right">Flowless</TableHead>
              <TableHead className="text-right">Ledger</TableHead>
              <TableHead className="text-right">Difference</TableHead>
              <TableHead>Exception</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.items.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={8} className="h-24 text-center text-muted-foreground">
                  {d.problemsOnly ? "No problems on this run." : "No items."}
                </TableCell>
              </TableRow>
            ) : (
              d.items.map((i) => (
                <TableRow key={i.id}>
                  <TableCell>
                    <ReconciliationKindBadge kind={i.kind} accepted={i.accepted} />
                  </TableCell>
                  <TableCell>
                    {i.paymentEventId ? (
                      <Link href={`/payments/${i.paymentEventId}`} className="text-primary hover:underline">
                        {i.providerReference ?? "payment"}
                      </Link>
                    ) : (
                      (i.providerReference ?? "—")
                    )}
                    {i.channel && <span className="block text-xs text-muted-foreground">{PAYMENT_CHANNEL_LABELS[i.channel]}</span>}
                  </TableCell>
                  <TableCell className="text-right">{money(i.providerAmount)}</TableCell>
                  <TableCell className="text-right">{money(i.flowlessAmount)}</TableCell>
                  <TableCell className="text-right">{money(i.ledgerAmount)}</TableCell>
                  <TableCell className="text-right">{i.difference === 0n ? "—" : money(i.difference)}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {i.exception ? (
                      <Link href="/exceptions" className="hover:underline">
                        open {ageText(i.exception.ageHours)} · {d.owners[i.id] ?? "no owner yet"}
                      </Link>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                  <TableCell>{d.can.reverse && i.exception && !i.accepted && isAcceptableKind(i.kind) && <AcceptDialog day={d.run.day} itemKey={i.key} label={RECONCILIATION_KIND_LABELS[i.kind]} />}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <p className="mt-3 text-sm text-muted-foreground">Ledger differences cannot be accepted. Repair them by posting the payment again or reversing it from its page.</p>
    </>
  );
}
