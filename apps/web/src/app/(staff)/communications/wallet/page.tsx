import Link from "next/link";
import { Suspense } from "react";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getWallet } from "@/data/communications";
import { formatWhen } from "@/lib/dates";
import { WALLET_KIND_LABELS } from "@/lib/communications-view";
import { ReconcileButton, TopUpDialog } from "./wallet-dialogs";

export const metadata = { title: "SMS wallet" };

// N-05: the balance is the sum of an append-only ledger, per currency; nothing here edits it.
export default function WalletPage({ searchParams }: PageProps<"/communications/wallet">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Wallet searchParams={searchParams} />
    </Suspense>
  );
}

async function Wallet({ searchParams }: { searchParams: PageProps<"/communications/wallet">["searchParams"] }) {
  const params = await searchParams;
  const d = await getWallet(typeof params.currency === "string" ? params.currency : undefined);
  const t = d.threshold;
  return (
    <>
      <PageHeader
        title="SMS wallet"
        description="The money that pays for messages. The balance is worked out from the ledger every time; top-ups add to it and each accepted message charges it. A message that the wallet cannot cover waits instead of being dropped."
        actions={
          d.can.configure && (
            <>
              <ReconcileButton />
              <TopUpDialog currency={d.currency} />
            </>
          )
        }
      />
      <ul className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Balances">
        {d.balances.length === 0 ? (
          <li className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">Nothing in the wallet yet. Top up to start sending.</li>
        ) : (
          d.balances.map((b) => (
            <li key={b.currency} className="rounded-xl border bg-card p-4">
              <p className="label-caps text-muted-foreground">{b.currency}</p>
              <p className="text-2xl font-semibold">
                <MoneyText value={{ amountMinor: b.balance, currency: b.currency }} locale={d.locale} />
              </p>
              {t && t.currency === b.currency && (t.lowBalanceThreshold ?? 0) > 0 && (
                <p className={`text-xs ${b.balance < BigInt(t.lowBalanceThreshold ?? 0) ? "text-destructive" : "text-muted-foreground"}`}>
                  Alert below <MoneyText value={{ amountMinor: BigInt(t.lowBalanceThreshold ?? 0), currency: b.currency }} locale={d.locale} tone="plain" />
                </p>
              )}
            </li>
          ))
        )}
      </ul>
      {t && (
        <p className="mb-6 text-sm text-muted-foreground">
          Low-balance alert: {(t.lowBalanceThreshold ?? 0) > 0 ? `below ${t.lowBalanceThreshold} minor units of ${t.currency}` : "off"}. Variance tolerated in reconciliation: {t.varianceTolerance ?? 0} minor units. Change them in{" "}
          <Link href="/settings/communications" className="text-primary hover:underline">
            Communications settings
          </Link>
          .
        </p>
      )}
      <h2 className="mb-2 font-semibold">Ledger</h2>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>When</TableHead>
              <TableHead>Entry</TableHead>
              <TableHead>Reference</TableHead>
              <TableHead>Note</TableHead>
              <TableHead className="text-right">Amount</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.ledger.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  No entries.
                </TableCell>
              </TableRow>
            ) : (
              d.ledger.map((e) => (
                <TableRow key={e.id}>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(e.createdAt, d.locale, d.timeZone)}</TableCell>
                  <TableCell>
                    {e.messageId ? (
                      <Link href={`/communications/${e.messageId}`} className="text-primary hover:underline">
                        {WALLET_KIND_LABELS[e.kind] ?? e.kind}
                      </Link>
                    ) : (
                      (WALLET_KIND_LABELS[e.kind] ?? e.kind)
                    )}
                    {e.actor && <span className="block text-xs text-muted-foreground">{e.actor}</span>}
                  </TableCell>
                  <TableCell className="font-mono text-xs">{e.reference ?? ""}</TableCell>
                  <TableCell className="text-muted-foreground">{e.note}</TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: e.amount, currency: e.currency }} locale={d.locale} />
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
