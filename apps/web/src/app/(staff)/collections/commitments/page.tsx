import Link from "next/link";
import { Suspense } from "react";
import { AccountLink } from "@/components/collections/badges";
import { ListFilters } from "@/components/list-filters";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listCommitments } from "@/data/collection-commitments";
import { formatDay } from "@/lib/billing-view";
import { commitmentState, commitmentStatusOptions } from "@/lib/collection-tasks-view";
import { CheckCommitmentsButton, CreateCommitmentDialog } from "./commitment-dialogs";

export const metadata = { title: "Commitments" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// D-02: promises to pay with a schedule. One in good standing keeps the account off the disconnection list.
export default function CommitmentsPage({ searchParams }: PageProps<"/collections/commitments">) {
  return (
    <>
      <PageHeader
        title="Commitments"
        description="Payment promises with a schedule. While one is in good standing the account stays off the disconnection list; a missed installment, after the grace days, defaults it and the account can be listed again."
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Commitments searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Commitments({ searchParams }: { searchParams: PageProps<"/collections/commitments">["searchParams"] }) {
  const params = await searchParams;
  const data = await listCommitments({ status: one(params.status), standing: one(params.standing) });
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: data.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const kindLabel = (key: string) => data.kinds.kinds.find((k) => k.key === key)?.label ?? key;
  return (
    <>
      {data.can.manage && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <CreateCommitmentDialog kinds={data.kinds.kinds} graceDays={data.kinds.graceDays} currency={data.currency} today={today} />
          <CheckCommitmentsButton />
          <Link href="/exceptions/queue?type=STUCK_COMMITMENT" className="text-sm text-primary hover:underline">
            Commitment exceptions
          </Link>
        </div>
      )}
      <ListFilters
        filters={[
          { param: "status", label: "Any status", options: commitmentStatusOptions },
          { param: "standing", label: "Any standing", options: [{ value: "good", label: "In good standing" }, { value: "not_good", label: "Not in good standing" }] },
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Commitments, newest first</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Account</TableHead>
              <TableHead scope="col">Kind</TableHead>
              <TableHead scope="col" className="text-right">
                Promised
              </TableHead>
              <TableHead scope="col" className="text-right">
                Paid since start
              </TableHead>
              <TableHead scope="col">Next due</TableHead>
              <TableHead scope="col">Standing</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.commitments.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  No commitments match.
                </TableCell>
              </TableRow>
            ) : (
              data.commitments.map((c) => {
                const state = commitmentState(c);
                const label = data.labels.get(c.accountId);
                return (
                  <TableRow key={c.id}>
                    <TableCell>
                      <AccountLink number={label?.number ?? null} name={label?.customerName ?? null} />
                    </TableCell>
                    <TableCell>
                      <Link href={`/collections/commitments/${c.id}`} className="font-medium text-primary hover:underline">
                        {kindLabel(c.kind)}
                      </Link>
                      <span className="block text-xs text-muted-foreground">From {formatDay(c.startsOn, data.locale)}</span>
                    </TableCell>
                    <TableCell className="text-right">
                      <MoneyText value={{ amountMinor: c.total, currency: c.currency }} locale={data.locale} />
                    </TableCell>
                    <TableCell className="text-right">
                      <MoneyText value={{ amountMinor: c.paid, currency: c.currency }} locale={data.locale} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{c.status === "active" && c.nextDue ? formatDay(c.nextDue.dueOn, data.locale) : <span className="text-muted-foreground">-</span>}</TableCell>
                    <TableCell>
                      <Badge variant={state.tone}>{state.label}</Badge>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>
      {data.truncated && <p className="mt-3 text-sm text-muted-foreground">Showing the newest 200. Narrow the filters to see others.</p>}
    </>
  );
}
