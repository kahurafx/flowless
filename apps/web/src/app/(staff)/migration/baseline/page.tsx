import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getBaselineHolds } from "@/data/migration";
import { formatWhen, relativeTo } from "@/lib/dates";
import { ScanButton } from "./scan-button";

export const metadata = { title: "No baseline" };

// Q-08: an account whose meter has no trusted last reading is held, not estimated; the first verified reading becomes the baseline.
export default function BaselinePage() {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Baseline />
    </Suspense>
  );
}

async function Baseline() {
  const d = await getBaselineHolds();
  return (
    <>
      <PageHeader
        title="No baseline reading"
        description="An imported account with a meter but no trusted last reading is not billed for consumption and not estimated. The first verified reading is taken as the baseline and is not billed; the next cycle bills from it. A hold clears by itself when that reading is recorded."
        actions={d.can.run && <ScanButton />}
      />
      {!d.can.run && <p className="mb-4 rounded-lg bg-muted p-3 text-sm">Scanning needs permission to run data imports.</p>}
      {d.holds === null ? (
        <p className="rounded-lg bg-muted p-4 text-sm">The list of holds is part of the exception queue, which needs permission to read exceptions.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Hold</TableHead>
                <TableHead>Age</TableHead>
                <TableHead>Owner</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.holds.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={4} className="h-24 text-center text-muted-foreground">
                    No account is held. Run a scan after an import to be sure.
                  </TableCell>
                </TableRow>
              ) : (
                d.holds.map((h) => (
                  <TableRow key={h.id}>
                    <TableCell className="max-w-xl">
                      <Link href="/exceptions/queue?type=NO_BASELINE" className="font-medium text-primary hover:underline">
                        {h.title}
                      </Link>
                      <span className="block text-xs text-muted-foreground">{h.detail}</span>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-muted-foreground" title={formatWhen(h.raisedAt, d.locale, d.timeZone)}>
                      {relativeTo(h.raisedAt, d.asOf, d.locale)}
                    </TableCell>
                    <TableCell>{h.owner ?? "Unassigned"}</TableCell>
                    <TableCell>
                      <Badge variant={h.status === "open" ? "warning" : "info"}>{h.status === "open" ? "Open" : "In progress"}</Badge>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
}
