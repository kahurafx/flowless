import Link from "next/link";
import { Suspense } from "react";
import { AccountLink, RequestResultBadge } from "@/components/collections/badges";
import { ListFilters } from "@/components/list-filters";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { personName } from "@/data/collection-tasks";
import { listServiceRequests } from "@/data/disconnection";
import { REQUEST_KIND_LABELS, REQUEST_MODE_LABELS, REQUEST_RESULT_LABELS } from "@/lib/collection-tasks-view";
import { formatWhen } from "@/lib/dates";
import { SERVICE_REQUEST_RESULTS } from "@flowless/shared-types";
import { ReconnectDialog } from "../disconnection/reconnect-dialog";

export const metadata = { title: "Disconnection requests" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// D-03: every disconnection or reconnection asked of the field or recorded by the office, and how it ended.
export default function RequestsPage({ searchParams }: PageProps<"/collections/requests">) {
  return (
    <>
      <PageHeader
        title="Disconnection and reconnection requests"
        description="Each request is a job raised for the field or a change the office recorded. It ends once: carried out, held back (a payment or promise arrived in the meantime), not carried out in the field, or cancelled."
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Requests searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Requests({ searchParams }: { searchParams: PageProps<"/collections/requests">["searchParams"] }) {
  const params = await searchParams;
  const data = await listServiceRequests({ kind: one(params.kind), state: one(params.state), result: one(params.result) });
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {data.can.manage && <ReconnectDialog canRaise={data.licensed.workOrders} canRecord={data.can.changeStatus} />}
        <Link href="/exceptions/queue?type=DISCONNECTION_NOT_EXECUTED" className="text-sm text-primary hover:underline">
          Exceptions: disconnections not carried out
        </Link>
        <Link href="/collections/disconnection" className="text-sm text-primary hover:underline">
          Disconnection list
        </Link>
      </div>
      <ListFilters
        filters={[
          { param: "kind", label: "Any kind", options: [{ value: "disconnection", label: "Disconnection" }, { value: "reconnection", label: "Reconnection" }] },
          { param: "state", label: "Open and closed", options: [{ value: "open", label: "Waiting for a result" }, { value: "closed", label: "Closed" }] },
          { param: "result", label: "Any result", options: SERVICE_REQUEST_RESULTS.map((value) => ({ value, label: REQUEST_RESULT_LABELS[value] })) },
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Disconnection and reconnection requests, newest first</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Asked</TableHead>
              <TableHead scope="col">Account</TableHead>
              <TableHead scope="col">Request</TableHead>
              <TableHead scope="col">Job or reason</TableHead>
              <TableHead scope="col">Result</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.requests.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  No requests match.
                </TableCell>
              </TableRow>
            ) : (
              data.requests.map((r) => {
                const label = data.labels.get(r.accountId);
                return (
                  <TableRow key={r.id}>
                    <TableCell className="whitespace-nowrap">
                      {formatWhen(r.createdAt, data.locale, data.timeZone)}
                      <span className="block text-xs text-muted-foreground">{personName(data.people, r.requestedByUserId)}</span>
                    </TableCell>
                    <TableCell>
                      <AccountLink number={label?.number ?? null} name={label?.customerName ?? null} />
                    </TableCell>
                    <TableCell>
                      {REQUEST_KIND_LABELS[r.kind]}
                      <span className="block">
                        <Badge variant="outline">{REQUEST_MODE_LABELS[r.mode]}</Badge>
                      </span>
                    </TableCell>
                    <TableCell className="max-w-72">
                      {r.workOrderCode ? (
                        data.licensed.workOrders && r.workOrderId ? (
                          <Link href={`/work-orders/${r.workOrderId}`} className="text-primary hover:underline">
                            Job {r.workOrderCode}
                          </Link>
                        ) : (
                          <span>Job {r.workOrderCode}</span>
                        )
                      ) : (
                        <span>{r.reason}</span>
                      )}
                      {r.taskId && (
                        <span className="block text-xs">
                          <Link href={`/collections/tasks/${r.taskId}`} className="text-primary hover:underline">
                            Collection task
                          </Link>
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      <RequestResultBadge result={r.result} />
                      {r.closedAt && <span className="block text-xs text-muted-foreground">{formatWhen(r.closedAt, data.locale, data.timeZone, "date")}</span>}
                      {r.resultNote && <span className="block max-w-64 text-xs text-muted-foreground">{r.resultNote}</span>}
                      {(r.result === "held" || r.result === "not_executed") && (
                        <Link href="/exceptions/queue?type=DISCONNECTION_NOT_EXECUTED" className="block text-xs text-primary hover:underline">
                          See the exception
                        </Link>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>
      {data.truncated && <p className="mt-3 text-sm text-muted-foreground">Showing the newest 500. Narrow the filters to see others.</p>}
    </>
  );
}
