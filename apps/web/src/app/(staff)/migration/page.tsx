import Link from "next/link";
import { Suspense } from "react";
import { BatchStatusBadge } from "@/components/migration/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listImportBatches } from "@/data/migration";
import { formatWhen } from "@/lib/dates";
import { NewBatchDialog } from "./new-batch";

export const metadata = { title: "Data import" };

// Q-01 to Q-04: batches of legacy data. Upload, check, dry-run, commit in chunks, roll back by batch.
export default function MigrationPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Batches />
    </Suspense>
  );
}

async function Batches() {
  const d = await listImportBatches();
  return (
    <>
      <PageHeader
        title="Data import"
        description="Bring in customers, accounts, meters, balances and history from the legacy system. Every batch is checked and shown as a dry run before anything is written, importing the same legacy record twice creates it once, and a batch can be rolled back."
        actions={
          <>
            <Button variant="outline" render={<Link href="/migration/templates" />}>
              Templates
            </Button>
            {d.can.run && <NewBatchDialog />}
          </>
        }
      />
      {!d.can.run && <p className="mb-4 rounded-lg bg-muted p-3 text-sm">You can look at batches. Creating and running them needs permission to run data imports.</p>}
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Batch</TableHead>
              <TableHead>Tier</TableHead>
              <TableHead>State</TableHead>
              <TableHead>Started</TableHead>
              <TableHead>Finished</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.batches.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  No batches yet.
                </TableCell>
              </TableRow>
            ) : (
              d.batches.map((b) => (
                <TableRow key={b.id}>
                  <TableCell>
                    <Link href={`/migration/${b.id}`} className="font-medium text-primary hover:underline">
                      {b.name}
                    </Link>
                    {b.failureReason && <span className="block max-w-md truncate text-xs text-destructive">{b.failureReason}</span>}
                  </TableCell>
                  <TableCell>{b.tier}</TableCell>
                  <TableCell>
                    <BatchStatusBadge status={b.status} />
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(b.createdAt, d.locale, d.timeZone)}</TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{b.committedAt ? formatWhen(b.committedAt, d.locale, d.timeZone) : b.rolledBackAt ? `Rolled back ${formatWhen(b.rolledBackAt, d.locale, d.timeZone)}` : "—"}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
