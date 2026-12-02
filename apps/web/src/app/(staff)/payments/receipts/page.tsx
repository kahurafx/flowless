import Link from "next/link";
import { Suspense } from "react";
import { MoneyText } from "@/components/money-text";
import { PaymentStateBadge } from "@/components/payments/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getManualReceipts } from "@/data/payments";
import { formatWhen } from "@/lib/dates";
import { PAYMENT_CHANNEL_LABELS } from "@/lib/payments-view";
import { RecordReceiptDialog } from "./receipt-form";

export const metadata = { title: "Manual receipts" };

// P-09: cash, cheque and bulk receipts. A cancellation is asked for from the payment's page.
const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

export default function ReceiptsPage({ searchParams }: PageProps<"/payments/receipts">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Receipts searchParams={searchParams} />
    </Suspense>
  );
}

async function Receipts({ searchParams }: { searchParams: PageProps<"/payments/receipts">["searchParams"] }) {
  const params = await searchParams;
  const d = await getManualReceipts();
  return (
    <>
      <PageHeader
        title="Manual receipts"
        description="Cash, cheque and bulk money taken by staff. Each has a client-minted id, a channel and a reference, so recording one twice never posts twice. Large receipts wait for an approval; to undo a posted one, open it and ask to cancel the receipt."
        actions={d.can.receipt && <RecordReceiptDialog currency={d.currency} accountNumber={one(params.account)} />}
      />
      {d.pendingApprovals > 0 && (
        <p className="mb-4 rounded-lg bg-muted p-3 text-sm">
          {d.pendingApprovals} large receipt{d.pendingApprovals === 1 ? " is" : "s are"} waiting for an approval on{" "}
          <Link href="/approvals?view=open" className="text-primary hover:underline">
            Approvals
          </Link>
          . They are not in the list below until they are approved.
        </p>
      )}
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Reference</TableHead>
              <TableHead>Channel</TableHead>
              <TableHead>Account</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead>State</TableHead>
              <TableHead>Recorded</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.page.items.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  No manual receipts yet.
                </TableCell>
              </TableRow>
            ) : (
              d.page.items.map((p) => (
                <TableRow key={p.id}>
                  <TableCell>
                    <Link href={`/payments/${p.id}`} className="font-medium text-primary hover:underline">
                      {p.providerReference}
                    </Link>
                  </TableCell>
                  <TableCell>{PAYMENT_CHANNEL_LABELS[p.channel]}</TableCell>
                  <TableCell>{p.accountNumber ?? <span className="text-muted-foreground">{p.accountReference ?? "none"}</span>}</TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: p.amount, currency: p.currency }} locale={d.locale} />
                  </TableCell>
                  <TableCell>
                    <PaymentStateBadge state={p.state} />
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(p.recordedAt, d.locale, d.timeZone)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
