import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listCollectionRuns, personName } from "@/data/collection-tasks";
import { formatDay } from "@/lib/billing-view";
import { formatWhen } from "@/lib/dates";
import { RunPanel } from "./run-panel";

export const metadata = { title: "Collection runs" };

// D-01: the evaluation runs (daily and on demand), and a preview that writes nothing.
export default function CollectionRunsPage() {
  return (
    <>
      <PageHeader
        title="Collection runs"
        description="Each run looks at every account with overdue bills, raises or keeps the tasks its stage calls for, and sends reminders. The daily run is off until it is switched on in the Collections settings."
        actions={
          <Link href="/collections/tasks" className="text-sm text-primary hover:underline">
            Back to tasks
          </Link>
        }
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Runs />
      </Suspense>
    </>
  );
}

const num = (summary: unknown, key: string): number => {
  const v = typeof summary === "object" && summary !== null ? (summary as Record<string, unknown>)[key] : undefined;
  return typeof v === "number" ? v : 0;
};

async function Runs() {
  const data = await listCollectionRuns();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: data.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return (
    <>
      <RunPanel canRun={data.can.manage} today={today} currency={data.currency} locale={data.locale} />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Past runs, newest first</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Ran</TableHead>
              <TableHead scope="col">For the day</TableHead>
              <TableHead scope="col">How</TableHead>
              <TableHead scope="col" className="text-right">
                With arrears
              </TableHead>
              <TableHead scope="col" className="text-right">
                At a stage
              </TableHead>
              <TableHead scope="col" className="text-right">
                Tasks raised
              </TableHead>
              <TableHead scope="col" className="text-right">
                Cleared
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.runs.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                  No run yet. Preview one above, or switch on the daily run in the settings.
                </TableCell>
              </TableRow>
            ) : (
              data.runs.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="whitespace-nowrap">{formatWhen(r.createdAt, data.locale, data.timeZone)}</TableCell>
                  <TableCell>{formatDay(r.asOf, data.locale)}</TableCell>
                  <TableCell>
                    {r.trigger === "schedule" ? <Badge variant="secondary">Daily</Badge> : <Badge variant="outline">By {personName(data.people, r.actorUserId) ?? "a colleague"}</Badge>}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{num(r.summary, "accountsWithArrears")}</TableCell>
                  <TableCell className="text-right tabular-nums">{num(r.summary, "accountsAtStage")}</TableCell>
                  <TableCell className="text-right tabular-nums">{num(r.summary, "created")}</TableCell>
                  <TableCell className="text-right tabular-nums">{num(r.summary, "cleared")}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
