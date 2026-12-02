import Link from "next/link";
import { Suspense } from "react";
import { AccountLink, ExclusionReasonBadge, PageLinks } from "@/components/collections/badges";
import { ListFilters } from "@/components/list-filters";
import { DownloadButton } from "@/components/migration/download-button";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getDisconnectionList, LIST_PAGE } from "@/data/disconnection";
import { formatDay } from "@/lib/billing-view";
import { EXCLUSION_REASON_LABELS } from "@/lib/collection-tasks-view";
import { EXCLUSION_REASONS } from "@flowless/shared-types";
import { exportListAction } from "./actions";
import { EligibleTable } from "./eligible-table";
import { ReconnectDialog } from "./reconnect-dialog";

export const metadata = { title: "Disconnection list" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// D-02, D-03: who may be disconnected today, and who is kept off the list and why.
export default function DisconnectionPage({ searchParams }: PageProps<"/collections/disconnection">) {
  return (
    <>
      <PageHeader
        title="Disconnection list"
        description="Accounts that reached a disconnection stage, as of today. An account with a commitment in good standing, an open dispute, an open reading disagreement or a pending payment claim is kept off the list and shown below with the reason. The list is worked out on every visit, so a payment or promise made a moment ago already counts."
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Disconnection searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Disconnection({ searchParams }: { searchParams: PageProps<"/collections/disconnection">["searchParams"] }) {
  const params = await searchParams;
  const data = await getDisconnectionList({ offset: one(params.offset), reason: one(params.reason) });
  const { list } = data;
  const link = (offset: number) => `/collections/disconnection${offset > 0 ? `?offset=${offset}` : ""}`;
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <DownloadButton label="Download list (CSV)" load={exportListAction} />
        {data.can.manage && <ReconnectDialog canRaise={data.licensed.workOrders} canRecord={data.can.changeStatus} accountNumber={one(params.account)} />}
        <Link href="/collections/requests" className="text-sm text-primary hover:underline">
          Requests and results
        </Link>
        <Link href="/exceptions/queue?type=DISCONNECTION_NOT_EXECUTED" className="text-sm text-primary hover:underline">
          Disconnections not carried out
        </Link>
      </div>
      {!data.licensed.workOrders && data.can.manage && (
        <p className="mb-3 rounded-lg bg-muted p-3 text-sm">Work Orders is not licensed here, so jobs cannot be raised. Use Record disconnection once the office has disconnected an account.</p>
      )}
      <p className="mb-3 text-sm text-muted-foreground" aria-live="polite">
        As of {formatDay(list.asOf, data.locale)}: {list.eligible.length} may be disconnected, {list.excluded.length} kept off{data.reason ? ` for ${EXCLUSION_REASON_LABELS[data.reason].toLowerCase()}` : ""}
        {list.truncated ? ". There are more entries on the next page" : ""}.
      </p>

      <section aria-labelledby="eligible" className="mb-8">
        <h2 id="eligible" className="mb-2 font-semibold">
          May be disconnected
        </h2>
        <EligibleTable
          rows={list.eligible.map((e) => ({ taskId: e.taskId, accountNumber: e.accountNumber, customerName: e.customerName, stageKey: e.stageKey, overdueAmount: e.overdueAmount, daysOverdue: e.daysOverdue, oldestDueOn: e.oldestDueOn, includesImported: e.includesImported, assignee: null }))}
          currency={data.currency}
          locale={data.locale}
          canManage={data.can.manage}
          canRecord={data.can.changeStatus}
          workOrders={data.licensed.workOrders}
        />
      </section>

      <section aria-labelledby="excluded">
        <h2 id="excluded" className="mb-2 font-semibold">
          Kept off the list
        </h2>
        <ListFilters filters={[{ param: "reason", label: "Any reason", options: EXCLUSION_REASONS.map((value) => ({ value, label: EXCLUSION_REASON_LABELS[value] })) }]} />
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <caption className="sr-only">Accounts kept off the disconnection list, with the reasons</caption>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead scope="col">Account</TableHead>
                <TableHead scope="col" className="text-right">
                  Overdue
                </TableHead>
                <TableHead scope="col" className="text-right">
                  Days overdue
                </TableHead>
                <TableHead scope="col">Why it is kept off</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.excluded.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={4} className="h-20 text-center text-muted-foreground">
                    No account is being kept off the list{data.reason ? " for that reason" : ""}.
                  </TableCell>
                </TableRow>
              ) : (
                list.excluded.map((e) => (
                  <TableRow key={e.taskId}>
                    <TableCell>
                      <AccountLink number={e.accountNumber} name={e.customerName} />
                    </TableCell>
                    <TableCell className="text-right">
                      <MoneyText value={{ amountMinor: e.overdueAmount, currency: data.currency }} locale={data.locale} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{e.daysOverdue}</TableCell>
                    <TableCell>
                      <ul className="grid gap-1.5">
                        {e.reasons.map((r) => (
                          <li key={`${r.reason}-${r.ref ?? ""}`} className="text-sm">
                            <ExclusionReasonBadge reason={r.reason} />
                            <span className="ml-2">{r.detail}</span>
                            {r.reason === "commitment_in_good_standing" && r.ref && (
                              <Link href={`/collections/commitments/${r.ref}`} className="ml-2 text-primary hover:underline">
                                Open commitment
                              </Link>
                            )}
                          </li>
                        ))}
                      </ul>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </section>
      <PageLinks previous={data.offset > 0 ? link(Math.max(0, data.offset - LIST_PAGE)) : null} next={list.nextOffset !== null ? link(list.nextOffset) : null} />
    </>
  );
}
