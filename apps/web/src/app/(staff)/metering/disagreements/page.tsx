import Link from "next/link";
import { Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BILLED_LOOKUP_CAP, listDisagreements } from "@/data/disagreements";
import { formatWhen } from "@/lib/dates";
import { AGE_FILTER_OPTIONS, DISAGREEMENT_ORIGIN_LABELS, DISAGREEMENT_REASON_LABELS, DISAGREEMENT_STATE_LABELS, DISAGREEMENT_STATE_TONES, PRIORITY_LABELS, PRIORITY_TONES } from "@/lib/portal-view";

export const metadata = { title: "Reading disagreements" };

// M-03, M-11: a customer's reading that differs from the meter reader's, or a bill dispute. High priority first.
export default function DisagreementsPage({ searchParams }: PageProps<"/metering/disagreements">) {
  return (
    <>
      <PageHeader
        title="Reading disagreements"
        description="Customer readings that do not agree with the meter reader's, and bill disputes. Open a case to see both readings side by side and decide: keep the reader's, accept the customer's, or ask for a re-read."
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Queue searchParams={searchParams} />
      </Suspense>
    </>
  );
}

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

async function Queue({ searchParams }: { searchParams: PageProps<"/metering/disagreements">["searchParams"] }) {
  const params = await searchParams;
  const d = await listDisagreements({ state: one(params.state), priority: one(params.priority), age: one(params.age), billed: one(params.billed) });
  return (
    <>
      <ListFilters
        filters={[
          { param: "state", label: "Open", options: [{ value: "resolved", label: "Resolved" }, { value: "all", label: "Open and resolved" }] },
          { param: "priority", label: "Any priority", options: [{ value: "high", label: "High" }, { value: "normal", label: "Normal" }] },
          { param: "age", label: "Any age", options: AGE_FILTER_OPTIONS },
          { param: "billed", label: "Billed or not", options: [{ value: "yes", label: "Period already billed" }, { value: "no", label: "Not billed yet" }] },
        ]}
      />
      {d.truncatedLookup && (
        <p role="note" className="mb-3 rounded-lg bg-warning/10 p-3 text-sm">
          The bill status is looked up one case at a time, so only the first {BILLED_LOOKUP_CAP} cases were checked. Narrow the list with another filter to see the rest.
        </p>
      )}
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Case</TableHead>
              <TableHead>Account</TableHead>
              <TableHead>Why</TableHead>
              <TableHead>Priority</TableHead>
              <TableHead>State</TableHead>
              <TableHead>Opened</TableHead>
              <TableHead className="text-right">Age</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                  {d.state === "open" ? "No disagreement is waiting." : "No cases match."}
                </TableCell>
              </TableRow>
            ) : (
              d.rows.map((r) => {
                const l = r.accountId ? d.accountLabels[r.accountId] : undefined;
                return (
                  <TableRow key={r.id}>
                    <TableCell>
                      <Link href={`/metering/disagreements/${r.id}`} className="font-medium text-primary hover:underline">
                        {r.reference}
                      </Link>
                    </TableCell>
                    <TableCell>{l ? `${l.number} · ${l.customerName}` : "-"}</TableCell>
                    <TableCell>
                      {DISAGREEMENT_REASON_LABELS[r.reason] ?? r.reason}
                      <span className="block text-xs text-muted-foreground">{DISAGREEMENT_ORIGIN_LABELS[r.origin] ?? r.origin}</span>
                    </TableCell>
                    <TableCell>
                      <Badge variant={PRIORITY_TONES[r.priority]}>{PRIORITY_LABELS[r.priority]}</Badge>
                    </TableCell>
                    <TableCell className="space-x-1">
                      <Badge variant={DISAGREEMENT_STATE_TONES[r.state]}>{DISAGREEMENT_STATE_LABELS[r.state]}</Badge>
                      {r.rereadRequested && r.state === "open" && <Badge variant="info">Re-read asked for</Badge>}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(r.openedAt, d.locale, d.timeZone)}</TableCell>
                    <TableCell className="text-right tabular">{r.ageDays === 0 ? "Today" : `${r.ageDays} d`}</TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
