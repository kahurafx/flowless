import Link from "next/link";
import { Suspense } from "react";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getSuspense } from "@/data/payments";
import { formatWhen } from "@/lib/dates";
import { PAYMENT_CHANNEL_LABELS, ageText, ageTone } from "@/lib/payments-view";
import { AssignDialog, RejectDialog } from "../payment-dialogs";

export const metadata = { title: "Suspense" };

// P-06: payments no account could be found for, oldest first. Each has an age and, once someone takes it, an owner.
const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

export default function SuspensePage({ searchParams }: PageProps<"/payments/suspense">) {
  return (
    <>
      <PageHeader
        title="Suspense"
        description="Payments that arrived without an account number we know. They stay here, with an age and an owner, until staff assign them to an account or reject them with a reason. Nothing is assigned by itself."
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Items searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Items({ searchParams }: { searchParams: PageProps<"/payments/suspense">["searchParams"] }) {
  const account = one((await searchParams).account);
  const d = await getSuspense();
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Age</TableHead>
            <TableHead>Reference</TableHead>
            <TableHead>Typed account</TableHead>
            <TableHead>Payer</TableHead>
            <TableHead className="text-right">Amount</TableHead>
            <TableHead>Owner</TableHead>
            <TableHead className="text-right">Resolve</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {d.items.length === 0 ? (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                Nothing in suspense.
              </TableCell>
            </TableRow>
          ) : (
            d.items.map((i) => (
              <TableRow key={i.id}>
                <TableCell>
                  <Badge variant={ageTone(i.ageHours)}>{ageText(i.ageHours)}</Badge>
                </TableCell>
                <TableCell>
                  <Link href={`/payments/${i.id}`} className="font-medium text-primary hover:underline">
                    {i.providerReference}
                  </Link>
                  <span className="block text-xs text-muted-foreground">
                    {PAYMENT_CHANNEL_LABELS[i.channel]} · {formatWhen(i.occurredAt, d.locale, d.timeZone)}
                  </span>
                </TableCell>
                <TableCell>{i.accountReference ?? <span className="text-muted-foreground">none</span>}</TableCell>
                <TableCell>
                  {[i.payerName, i.payerPhone].filter(Boolean).join(" · ") || <span className="text-muted-foreground">unknown</span>}
                  {i.candidates.length > 0 && <span className="block text-xs text-muted-foreground">{i.candidates.length} possible account{i.candidates.length === 1 ? "" : "s"}</span>}
                </TableCell>
                <TableCell className="text-right">
                  <MoneyText value={{ amountMinor: i.amount, currency: i.currency }} locale={d.locale} />
                </TableCell>
                <TableCell>{d.owners[i.id] ?? <span className="text-muted-foreground">Nobody yet</span>}</TableCell>
                <TableCell>
                  <div className="flex justify-end gap-2">
                    {d.can.allocate && <AssignDialog paymentEventId={i.id} suggestions={i.candidates.map((c) => ({ number: c.number, customerName: c.customerName, basis: c.basis }))} accountNumber={account} />}
                    {d.can.reverse && <RejectDialog paymentEventId={i.id} />}
                  </div>
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}
