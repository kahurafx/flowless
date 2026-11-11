import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getStatementBatch } from "@/data/payments";
import { PREVIEW_ACTION_LABELS, PREVIEW_ACTION_TONES, detailText } from "@/lib/payments-view";
import { CommitStatementDialog } from "./commit-button";

export const metadata = { title: "Statement" };

export default function StatementRoute({ params }: PageProps<"/payments/statements/[batchId]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/payments/statements" />}>
        <ArrowLeftIcon />
        Statement import
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Batch params={params} />
      </Suspense>
    </>
  );
}

async function Batch({ params }: { params: PageProps<"/payments/statements/[batchId]">["params"] }) {
  const { batchId } = await params;
  const d = await getStatementBatch(batchId);
  const s = d.detail.summary;
  const committed = s.committedAt !== null;
  return (
    <>
      <PageHeader
        eyebrow="Statement"
        title={s.fileName}
        description={
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {committed ? <Badge variant="success">Committed</Badge> : <Badge variant="warning">Dry run: nothing is posted yet</Badge>}
            <span className="tabular">
              {s.rowCount} lines · {s.validCount} valid · {s.errorCount} with errors · {s.skippedCount} skipped
            </span>
          </div>
        }
        actions={!committed && d.can.reverse && s.validCount > 0 && <CommitStatementDialog batchId={s.batchId} valid={s.validCount} errors={s.errorCount} />}
      />
      {d.preview && (
        <ul className="mb-4 flex flex-wrap gap-2" aria-label="What committing would do">
          {(Object.keys(PREVIEW_ACTION_LABELS) as (keyof typeof PREVIEW_ACTION_LABELS)[]).map((k) => (
            <li key={k} className="rounded-lg border bg-card px-3 py-1.5 text-sm">
              {PREVIEW_ACTION_LABELS[k]} <span className="tabular text-muted-foreground">{d.preview!.counts[k]}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Line</TableHead>
              <TableHead>Reference</TableHead>
              <TableHead>Account</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead>{committed ? "Outcome" : "Would do"}</TableHead>
              <TableHead>Detail</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.preview
              ? d.preview.rows.map((r) => (
                  <TableRow key={r.rowNumber}>
                    <TableCell className="tabular">{r.rowNumber}</TableCell>
                    <TableCell>{r.reference ?? "—"}</TableCell>
                    <TableCell>{r.accountReference ?? "—"}</TableCell>
                    <TableCell className="text-right">{r.amount === null ? "—" : <MoneyText value={{ amountMinor: r.amount, currency: d.currency }} locale={d.locale} />}</TableCell>
                    <TableCell>
                      <Badge variant={PREVIEW_ACTION_TONES[r.action]}>{PREVIEW_ACTION_LABELS[r.action]}</Badge>
                    </TableCell>
                    <TableCell className="max-w-md text-muted-foreground">{r.detail}</TableCell>
                  </TableRow>
                ))
              : d.detail.rows.map((r) => (
                  <TableRow key={r.rowNumber}>
                    <TableCell className="tabular">{r.rowNumber}</TableCell>
                    <TableCell>
                      {r.paymentEventId ? (
                        <Link href={`/payments/${r.paymentEventId}`} className="text-primary hover:underline">
                          {r.reference}
                        </Link>
                      ) : (
                        (r.reference ?? "—")
                      )}
                    </TableCell>
                    <TableCell>{r.accountReference ?? "—"}</TableCell>
                    <TableCell className="text-right">{r.amount === null ? "—" : <MoneyText value={{ amountMinor: r.amount, currency: r.currency ?? d.currency }} locale={d.locale} />}</TableCell>
                    <TableCell>
                      <Badge variant={r.outcome === "failed" || r.outcome === "rejected" ? "destructive" : r.outcome === "duplicate" ? "outline" : "success"}>{r.outcome ?? (r.errors.length ? "error" : "not committed")}</Badge>
                    </TableCell>
                    <TableCell className="max-w-md text-muted-foreground">{detailText(r.outcomeDetail) || (r.skipReason ?? r.errors.join("; "))}</TableCell>
                  </TableRow>
                ))}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
