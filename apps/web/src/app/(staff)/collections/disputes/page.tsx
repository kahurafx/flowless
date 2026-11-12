import { PlusIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { MoneyText } from "@/components/money-text";
import { ListFilters } from "@/components/list-filters";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getCollectionsAccess, listDisputes } from "@/data/collections-money";
import { formatWhen } from "@/lib/dates";
import { DISPUTE_OUTCOME_LABELS, DISPUTE_STATUS_LABELS, DISPUTE_STATUS_TONES } from "@/lib/collections-money-view";
import { money } from "@flowless/shared-types";

export const metadata = { title: "Disputes" };

// D-04: bill disputes and the rebates that settle them. A rebate is approved by the levels in the approval policy.
export default function DisputesPage({ searchParams }: PageProps<"/collections/disputes">) {
  return (
    <>
      <Suspense fallback={<Skeleton className="mb-6 h-16" />}>
        <Header />
      </Suspense>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <List searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Header() {
  const { can } = await getCollectionsAccess();
  return (
    <PageHeader
      title="Disputes"
      description="A customer disputes a bill or a period. Look into it, ask for an inspection if the meter is in question, then decide. A rebate goes to the approvers (accountant, then manager by default) before the credit note is posted. While a case is open the account stays off the disconnection list."
      actions={
        can.manage && (
          <Button render={<Link href="/collections/disputes/new" />}>
            <PlusIcon />
            Open a dispute
          </Button>
        )
      }
    />
  );
}

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

async function List({ searchParams }: { searchParams: PageProps<"/collections/disputes">["searchParams"] }) {
  const params = await searchParams;
  const d = await listDisputes({ status: one(params.status), q: one(params.q) });
  return (
    <>
      <ListFilters
        search={{ placeholder: "Search by reference, account, customer or bill" }}
        filters={[
          {
            param: "status",
            label: "Any status",
            options: [{ value: "live", label: "Not finished" }, ...Object.entries(DISPUTE_STATUS_LABELS).map(([value, label]) => ({ value, label }))],
          },
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Reference</TableHead>
              <TableHead>Account</TableHead>
              <TableHead>Customer</TableHead>
              <TableHead>About</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Rebate</TableHead>
              <TableHead>Opened</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                  No disputes match.
                </TableCell>
              </TableRow>
            ) : (
              d.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>
                    <Link href={`/collections/disputes/${r.id}`} className="font-medium text-primary hover:underline">
                      {r.reference}
                    </Link>
                  </TableCell>
                  <TableCell>
                    {r.accountNumber ? (
                      <Link href={`/accounts/${encodeURIComponent(r.accountNumber)}`} className="text-primary hover:underline">
                        {r.accountNumber}
                      </Link>
                    ) : (
                      "-"
                    )}
                  </TableCell>
                  <TableCell>{r.customerName ?? "-"}</TableCell>
                  <TableCell>{r.billNumber ? `Bill ${r.billNumber}` : r.period ? `Period ${r.period}` : "The account"}</TableCell>
                  <TableCell className="space-x-1 whitespace-nowrap">
                    <Badge variant={DISPUTE_STATUS_TONES[r.status]}>{DISPUTE_STATUS_LABELS[r.status]}</Badge>
                    {r.outcome && <Badge variant="outline">{DISPUTE_OUTCOME_LABELS[r.outcome]}</Badge>}
                  </TableCell>
                  <TableCell className="text-right">{r.rebateAmount !== null ? <MoneyText value={money(r.rebateAmount, d.currency)} locale={d.locale} /> : <span className="text-muted-foreground">-</span>}</TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(r.createdAt, d.locale, d.timeZone, "date")}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {d.rows.length >= 200 && <p className="mt-2 text-sm text-muted-foreground">Showing the newest 200. Narrow the list with the filters.</p>}
    </>
  );
}
