import { formatMoney } from "@flowless/shared-types";
import Link from "next/link";
import { Suspense } from "react";
import { AccountLink } from "@/components/collections/badges";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getCommitmentPage } from "@/data/collection-commitments";
import { personName } from "@/data/collection-tasks";
import { formatDay } from "@/lib/billing-view";
import { COMMITMENT_EVENT_LABELS, commitmentState, paidPercent } from "@/lib/collection-tasks-view";
import { formatWhen } from "@/lib/dates";
import { CancelCommitmentDialog } from "../commitment-dialogs";

export const metadata = { title: "Commitment" };

export default function CommitmentPage({ params }: PageProps<"/collections/commitments/[id]">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Commitment params={params} />
    </Suspense>
  );
}

async function Commitment({ params }: { params: PageProps<"/collections/commitments/[id]">["params"] }) {
  const { id } = await params;
  const { commitment: c, accountLabel, people, ...frame } = await getCommitmentPage(id);
  const state = commitmentState(c);
  const percent = paidPercent(c.paid, c.total);
  return (
    <>
      <PageHeader
        eyebrow="Commitment"
        title={`Promise of ${formatMoney({ amountMinor: c.total, currency: c.currency }, frame.locale)}`}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Badge variant={state.tone}>{state.label}</Badge>
            <Link href="/collections/commitments" className="text-primary hover:underline">
              All commitments
            </Link>
          </span>
        }
        actions={frame.can.manage && c.status === "active" ? <CancelCommitmentDialog id={c.id} /> : undefined}
      />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section aria-labelledby="schedule" className="rounded-xl border bg-card p-4">
          <h2 id="schedule" className="mb-3 font-semibold">
            Schedule
          </h2>
          <p className="mb-3 text-sm">
            <MoneyText value={{ amountMinor: c.paid, currency: c.currency }} locale={frame.locale} /> paid of <MoneyText value={{ amountMinor: c.total, currency: c.currency }} locale={frame.locale} /> since {formatDay(c.startsOn, frame.locale)} ({percent}%).{" "}
            <span className="text-muted-foreground">Payments of any kind count; a payment that bounces stops counting.</span>
          </p>
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <caption className="sr-only">Installments</caption>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead scope="col">No.</TableHead>
                  <TableHead scope="col">Due</TableHead>
                  <TableHead scope="col" className="text-right">
                    Amount
                  </TableHead>
                  <TableHead scope="col">Covered by payments</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {c.installments.map((i) => (
                  <TableRow key={i.no}>
                    <TableCell>{i.no}</TableCell>
                    <TableCell>{formatDay(i.dueOn, frame.locale)}</TableCell>
                    <TableCell className="text-right">
                      <MoneyText value={{ amountMinor: i.amount, currency: c.currency }} locale={frame.locale} />
                    </TableCell>
                    <TableCell>
                      {c.missedInstallmentNo === i.no ? <Badge variant="destructive">Missed</Badge> : i.covered ? <Badge variant="success">Covered</Badge> : <Badge variant="outline">Not yet</Badge>}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-xs text-muted-foreground">Account</dt>
              <dd>
                <AccountLink number={accountLabel?.number ?? null} name={accountLabel?.customerName ?? null} />
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Recorded by</dt>
              <dd>
                {personName(people, c.createdByUserId)} on {formatWhen(c.createdAt, frame.locale, frame.timeZone)}
              </dd>
            </div>
            {c.note && (
              <div className="sm:col-span-2">
                <dt className="text-xs text-muted-foreground">Note</dt>
                <dd>{c.note}</dd>
              </div>
            )}
          </dl>
          {c.status === "defaulted" && (
            <p className="mt-4 text-sm">
              A defaulted commitment is final; the customer can make a new one.{" "}
              <Link href="/exceptions/queue?type=STUCK_COMMITMENT" className="text-primary hover:underline">
                Commitment exceptions
              </Link>
            </p>
          )}
        </section>
        <section aria-labelledby="history" className="rounded-xl border bg-card p-4">
          <h2 id="history" className="mb-3 font-semibold">
            State history
          </h2>
          <ol className="grid gap-4">
            {[...c.history].reverse().map((e) => (
              <li key={e.id} className="grid gap-0.5 border-l-2 pl-3 text-sm">
                <span className="font-medium">
                  {COMMITMENT_EVENT_LABELS[e.kind] ?? e.kind}
                  {e.installmentNo ? ` (installment ${e.installmentNo})` : ""}
                </span>
                {e.note && <span>{e.note}</span>}
                <span className="text-xs text-muted-foreground">
                  {formatWhen(e.createdAt, frame.locale, frame.timeZone)} · {e.actorUserId ? (personName(people, e.actorUserId) ?? "A colleague") : "The daily check"}
                </span>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </>
  );
}
