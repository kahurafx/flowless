import Link from "next/link";
import { Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { MoneyText } from "@/components/money-text";
import { PaymentStateBadge } from "@/components/payments/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listPaymentQueue } from "@/data/payments";
import { formatWhen } from "@/lib/dates";
import { PAYMENT_CHANNEL_LABELS, PAYMENT_STATE_LABELS, channelOptions, stateOptions } from "@/lib/payments-view";
import { PAYMENT_STATES } from "@flowless/shared-types";

export const metadata = { title: "Payments" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// P-05: every payment in every state, newest first, with the count of each state.
export default function PaymentsPage({ searchParams }: PageProps<"/payments">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Queue searchParams={searchParams} />
    </Suspense>
  );
}

async function Queue({ searchParams }: { searchParams: PageProps<"/payments">["searchParams"] }) {
  const params = await searchParams;
  const data = await listPaymentQueue({ state: one(params.state), channel: one(params.channel), q: one(params.q), from: one(params.from), to: one(params.to), cursor: one(params.after) });
  const { page } = data;
  const withState = (s: string | null) => (s ? `/payments?state=${s}` : "/payments");
  return (
    <>
      <PageHeader title="Payments" description="Every payment in every state, newest first. A state is the newest row of its transition log; nothing here is edited, only moved by a recorded step." />
      <ul className="mb-4 flex flex-wrap gap-2" aria-label="Payments per state">
        <li>
          <Link href={withState(null)} className="block rounded-lg border bg-card px-3 py-1.5 text-sm hover:bg-muted">
            All
          </Link>
        </li>
        {PAYMENT_STATES.map((s) => (
          <li key={s}>
            <Link href={withState(s)} className={`block rounded-lg border px-3 py-1.5 text-sm hover:bg-muted ${params.state === s ? "bg-muted font-medium" : "bg-card"}`}>
              {PAYMENT_STATE_LABELS[s]} <span className="tabular text-muted-foreground">{data.counts[s] ?? 0}</span>
            </Link>
          </li>
        ))}
      </ul>
      <ListFilters
        search={{ placeholder: "Reference, account number, phone or payer" }}
        filters={[
          { param: "state", label: "Any state", options: stateOptions },
          { param: "channel", label: "Any channel", options: channelOptions },
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Reference</TableHead>
              <TableHead>Channel</TableHead>
              <TableHead>Account</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead>State</TableHead>
              <TableHead>Paid</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {page.items.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  No payments match.
                </TableCell>
              </TableRow>
            ) : (
              page.items.map((p) => (
                <TableRow key={p.id}>
                  <TableCell>
                    <Link href={`/payments/${p.id}`} className="font-medium text-primary hover:underline">
                      {p.providerReference}
                    </Link>
                    {p.openClaims > 0 && <span className="ml-2 text-xs text-muted-foreground">{p.openClaims} claim{p.openClaims === 1 ? "" : "s"}</span>}
                  </TableCell>
                  <TableCell>{PAYMENT_CHANNEL_LABELS[p.channel]}</TableCell>
                  <TableCell>
                    {p.accountNumber ? (
                      <Link href={`/accounts/${encodeURIComponent(p.accountNumber)}`} className="text-primary hover:underline">
                        {p.accountNumber}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">{p.accountReference ? `typed "${p.accountReference}"` : "none given"}</span>
                    )}
                    {p.customerName && <span className="block text-xs text-muted-foreground">{p.customerName}</span>}
                  </TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: p.amount, currency: p.currency }} locale={data.locale} />
                  </TableCell>
                  <TableCell>
                    <PaymentStateBadge state={p.state} />
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(p.occurredAt, data.locale, data.timeZone)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {page.nextCursor && (
        <div className="mt-4">
          <Button variant="outline" render={<Link href={`?${new URLSearchParams({ ...(Object.fromEntries(Object.entries(params).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])))), after: page.nextCursor }).toString()}`} />}>
            Older payments
          </Button>
        </div>
      )}
    </>
  );
}
