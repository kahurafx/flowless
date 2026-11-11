import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listStatementBatches } from "@/data/payments";
import { formatWhen } from "@/lib/dates";
import { PAYMENT_CHANNEL_LABELS, statementHint } from "@/lib/payments-view";
import type { PaymentChannel } from "@flowless/shared-types";
import { StatementUpload } from "./upload";

export const metadata = { title: "Statement import" };

// P-01: bank statement CSV import. Upload, see every line's errors and what committing would do, then commit.
export default function StatementsPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Statements />
    </Suspense>
  );
}

async function Statements() {
  const d = await listStatementBatches();
  return (
    <>
      <PageHeader
        title="Statement import"
        description="Upload the bank's CSV. Nothing is posted until you have seen the dry run and commit it; lines the bank API or an earlier file already delivered are recorded as repeats and never posted twice."
        actions={d.can.reverse && <StatementUpload />}
      />
      <p className="mb-4 rounded-lg bg-muted p-3 text-sm">
        <span className="font-medium">Expected columns.</span>{" "}
        {d.formatKnown ? statementHint(d.format) : "The column mapping is the organization's bank statement format, set under Payments settings."}{" "}
        {d.can.reverse ? null : "You need permission to reverse payments to upload."}
      </p>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>File</TableHead>
              <TableHead>Uploaded</TableHead>
              <TableHead className="text-right">Lines</TableHead>
              <TableHead className="text-right">Valid</TableHead>
              <TableHead className="text-right">Errors</TableHead>
              <TableHead>State</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.batches.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  No statements yet.
                </TableCell>
              </TableRow>
            ) : (
              d.batches.map((b) => (
                <TableRow key={b.batchId}>
                  <TableCell>
                    <Link href={`/payments/statements/${b.batchId}`} className="font-medium text-primary hover:underline">
                      {b.fileName}
                    </Link>
                    <span className="block text-xs text-muted-foreground">{PAYMENT_CHANNEL_LABELS[b.channel as PaymentChannel] ?? b.channel}</span>
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(b.createdAt, d.locale, d.timeZone)}</TableCell>
                  <TableCell className="tabular text-right">{b.rowCount}</TableCell>
                  <TableCell className="tabular text-right">{b.validCount}</TableCell>
                  <TableCell className="tabular text-right">{b.errorCount}</TableCell>
                  <TableCell>{b.committedAt ? <Badge variant="success">Committed</Badge> : <Badge variant="warning">Staged</Badge>}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
