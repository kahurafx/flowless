import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { MoneyText } from "@/components/money-text";
import { PaymentStateBadge } from "@/components/payments/badges";
import { PdfLinks } from "@/components/pdf-links";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getPaymentPage } from "@/data/payments";
import { formatWhen } from "@/lib/dates";
import { PAYMENT_CHANNEL_LABELS, PAYMENT_STATE_LABELS, paymentActions } from "@/lib/payments-view";
import { AssignDialog, CancelReceiptDialog, RejectDialog, RetryPostingButton, ReverseDialog } from "../payment-dialogs";

export const metadata = { title: "Payment" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

export default function PaymentRoute({ params, searchParams }: PageProps<"/payments/[id]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/payments" />}>
        <ArrowLeftIcon />
        Payments
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Payment params={params} searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Payment({ params, searchParams }: { params: PageProps<"/payments/[id]">["params"]; searchParams: PageProps<"/payments/[id]">["searchParams"] }) {
  const { id } = await params;
  const account = one((await searchParams).account);
  const d = await getPaymentPage(id);
  const p = d.payment;
  const money = { amountMinor: p.amount, currency: p.currency };
  const actions = paymentActions(p.state);
  const when = (x: Date | string) => formatWhen(x, d.locale, d.timeZone);
  const facts: [string, React.ReactNode][] = [
    ["Channel", PAYMENT_CHANNEL_LABELS[p.channel]],
    ["Amount", <MoneyText key="a" value={money} locale={d.locale} />],
    ["Paid", when(p.occurredAt)],
    ["Recorded", when(p.recordedAt)],
    ["Account typed by the payer", p.accountReference ?? "none"],
    ["Payer", [p.payerName, p.payerPhone].filter(Boolean).join(" · ") || "unknown"],
    [
      "Account",
      p.accountNumber ? (
        <Link key="n" href={`/accounts/${encodeURIComponent(p.accountNumber)}`} className="text-primary hover:underline">
          {p.accountNumber} · {p.customerName}
        </Link>
      ) : (
        "not matched"
      ),
    ],
    ["Receipt", d.receipt ? `${d.receipt.number}, issued ${when(d.receipt.issuedAt)}` : "none"],
  ];
  return (
    <>
      <PageHeader
        eyebrow={PAYMENT_CHANNEL_LABELS[p.channel]}
        title={p.providerReference}
        description={
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <PaymentStateBadge state={p.state} />
            <span>since {when(p.stateSince)}</span>
            {p.duplicateOfEventId && (
              <Link href={`/payments/${p.duplicateOfEventId}`} className="text-primary hover:underline">
                Repeat of the first record
              </Link>
            )}
          </div>
        }
        actions={
          <>
            {d.receipt && <PdfLinks href={`/payments/${p.id}/pdf`} />}
            {d.can.allocate && actions.retryPosting && <RetryPostingButton paymentEventId={p.id} />}
            {d.can.allocate && actions.assign && (
              <AssignDialog paymentEventId={p.id} suggestions={d.candidates.map((c) => ({ number: c.number, customerName: c.customerName, basis: c.basis }))} accountNumber={account} />
            )}
            {d.can.receipt && actions.cancelReceipt && d.receipt && <CancelReceiptDialog paymentEventId={p.id} receiptNumber={d.receipt.number} />}
            {d.can.reverse && actions.assign && <RejectDialog paymentEventId={p.id} />}
            {d.can.reverse && actions.reverse && !actions.assign && <ReverseDialog paymentEventId={p.id} posted={p.state === "allocated" || p.state === "reconciled"} />}
          </>
        }
      />
      {p.stateReason && <p className="mb-4 rounded-lg bg-muted p-3 text-sm">{p.stateReason}</p>}
      <dl className="mb-6 grid gap-x-8 gap-y-3 rounded-xl border bg-card p-4 sm:grid-cols-2">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt className="label-caps text-muted-foreground">{k}</dt>
            <dd className="text-sm">{v}</dd>
          </div>
        ))}
      </dl>

      {d.candidates.length > 0 && (
        <section className="mb-6" aria-labelledby="candidates">
          <h2 id="candidates" className="mb-2 font-semibold">
            Possible accounts
          </h2>
          <p className="mb-2 text-sm text-muted-foreground">Offered from the payer&apos;s phone or name. They are suggestions for staff and are never applied by themselves.</p>
          <ul className="grid gap-1 text-sm">
            {d.candidates.map((c) => (
              <li key={c.number}>
                {c.number} · {c.customerName} <span className="text-muted-foreground">({c.basis === "phone" ? "same phone" : "similar name"})</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="mb-6" aria-labelledby="history">
        <h2 id="history" className="mb-2 font-semibold">
          Transition history
        </h2>
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Step</TableHead>
                <TableHead>Move</TableHead>
                <TableHead>When</TableHead>
                <TableHead>By</TableHead>
                <TableHead>Reason</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.history.map((h) => (
                <TableRow key={h.id}>
                  <TableCell className="tabular">{h.step}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {h.fromState ? `${PAYMENT_STATE_LABELS[h.fromState]} → ` : ""}
                    {PAYMENT_STATE_LABELS[h.toState]}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{when(h.occurredAt)}</TableCell>
                  <TableCell>{d.actors[h.id] || h.source}</TableCell>
                  <TableCell className="max-w-md text-muted-foreground">{h.reason || "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </section>

      <section aria-labelledby="payload">
        <h2 id="payload" className="mb-2 font-semibold">
          Raw record
        </h2>
        <p className="mb-2 text-sm text-muted-foreground">Exactly what the provider or the cashier sent. It is never edited.</p>
        <pre className="max-h-96 overflow-auto rounded-xl border bg-card p-4 text-xs">{JSON.stringify(d.payload, null, 2)}</pre>
      </section>
    </>
  );
}
