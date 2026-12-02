import Link from "next/link";
import { Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { MoneyText } from "@/components/money-text";
import { PaymentStateBadge } from "@/components/payments/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listPaymentClaims } from "@/data/payments";
import { formatWhen } from "@/lib/dates";
import { CLAIM_STATUS_LABELS, ageText } from "@/lib/payments-view";
import { ConfirmClaimDialog, RecordClaimDialog, RejectClaimDialog } from "./claim-dialogs";

export const metadata = { title: "Payment claims" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// P-07: a payer says "this transaction code is mine". Claims never move money by themselves.
export default function ClaimsPage({ searchParams }: PageProps<"/payments/claims">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Claims searchParams={searchParams} />
    </Suspense>
  );
}

async function Claims({ searchParams }: { searchParams: PageProps<"/payments/claims">["searchParams"] }) {
  const params = await searchParams;
  const d = await listPaymentClaims(one(params.status));
  return (
    <>
      <PageHeader
        title="Payment claims"
        description="People who paid and quoted a transaction code. A claim never applies a payment on the claimer's word: it is confirmed only when the payment exists and the provider's own account number agrees, or by staff here."
        actions={d.can.receipt && <RecordClaimDialog accountNumber={one(params.account)} />}
      />
      <ListFilters filters={[{ param: "status", label: "Open claims", options: [{ value: "resolved", label: "Resolved" }, { value: "all", label: "All" }] }]} />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Code</TableHead>
              <TableHead>Claimed account</TableHead>
              <TableHead>Payment</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Age</TableHead>
              <TableHead className="text-right">Decide</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.claims.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  No claims.
                </TableCell>
              </TableRow>
            ) : (
              d.claims.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="font-medium">
                    {c.transactionCode}
                    {c.note && <span className="block max-w-64 truncate text-xs font-normal text-muted-foreground">{c.note}</span>}
                  </TableCell>
                  <TableCell>
                    {c.accountId ? (
                      <Link href={`/accounts/${encodeURIComponent(c.accountNumber)}`} className="text-primary hover:underline">
                        {c.accountNumber}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">{c.accountNumber} (unknown)</span>
                    )}
                    {c.customerName && <span className="block text-xs text-muted-foreground">{c.customerName}</span>}
                  </TableCell>
                  <TableCell>
                    {c.payment ? (
                      <span className="flex flex-wrap items-center gap-2">
                        <Link href={`/payments/${c.payment.id}`} className="text-primary hover:underline">
                          <MoneyText value={{ amountMinor: c.payment.amount, currency: c.payment.currency }} locale={d.locale} />
                        </Link>
                        <PaymentStateBadge state={c.payment.state} />
                      </span>
                    ) : (
                      <span className="text-muted-foreground">Not arrived yet</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge variant={c.status === "open" ? "warning" : "outline"}>{CLAIM_STATUS_LABELS[c.status] ?? c.status}</Badge>
                    {c.resolutionReason && <span className="block max-w-56 truncate text-xs text-muted-foreground">{c.resolutionReason}</span>}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {ageText(c.ageHours)}
                    <span className="block text-xs">{formatWhen(c.claimedAt, d.locale, d.timeZone)}</span>
                    {d.claimants[c.id] && <span className="block text-xs">by {d.claimants[c.id]}</span>}
                  </TableCell>
                  <TableCell>
                    {c.status === "open" && d.can.allocate && (
                      <div className="flex justify-end gap-2">
                        <ConfirmClaimDialog claimId={c.id} />
                        <RejectClaimDialog claimId={c.id} />
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
