import { money, WRITE_OFF_KINDS } from "@flowless/shared-types";
import Link from "next/link";
import { Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getWriteOffsPage } from "@/data/collections-money";
import { WRITE_OFF_EVENT_LABELS, WRITE_OFF_KIND_LABELS, WRITE_OFF_STATUS_LABELS, WRITE_OFF_STATUS_TONES } from "@/lib/collections-money-view";
import { formatWhen } from "@/lib/dates";
import { RequestDialog, RetryPostDialog } from "./request-dialog";

export const metadata = { title: "Write-offs and waivers" };

// D-05: write off a balance as bad debt, or waive penalty charges, by reason code and approval.
export default function WriteOffsPage({ searchParams }: PageProps<"/collections/write-offs">) {
  return (
    <>
      <PageHeader
        title="Write-offs and waivers"
        description="Clear an account's balance as bad debt, or waive penalty charges. Each request carries a reason code and goes to the approvers; the credit is posted when the last level approves. The status is read from the log of what happened."
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Content searchParams={searchParams} />
      </Suspense>
    </>
  );
}

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

async function Content({ searchParams }: { searchParams: PageProps<"/collections/write-offs">["searchParams"] }) {
  const params = await searchParams;
  const d = await getWriteOffsPage({ account: one(params.account), kind: one(params.kind), after: one(params.after) });
  const person = (id: string | null) => (id ? (d.people.find((p) => p.id === id)?.name ?? "A colleague") : "System");
  const m = (v: bigint) => <MoneyText value={money(v, d.currency)} locale={d.locale} />;
  const reasonLabel = (code: string) => d.reasons.find((r) => r.code === code)?.label ?? code;
  return (
    <div className="grid gap-6">
      <form method="get" className="flex flex-wrap items-end gap-2 rounded-xl border bg-card p-4" aria-label="Find an account">
        {one(params.kind) && <input type="hidden" name="kind" value={one(params.kind)} />}
        <div className="grid gap-1.5">
          <Label htmlFor="account">Account number</Label>
          <Input id="account" name="account" defaultValue={one(params.account) ?? ""} className="w-56" autoComplete="off" />
        </div>
        <Button type="submit" variant="outline">
          Show this account
        </Button>
        {d.account && (
          <Button variant="ghost" render={<Link href="/collections/write-offs" />}>
            All accounts
          </Button>
        )}
      </form>

      {d.searched && !d.account && (
        <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
          No account with that number, or it is outside the areas you can see.
        </p>
      )}

      {d.account && d.position && (
        <section className="grid gap-3 rounded-xl border bg-card p-4" aria-label="Position">
          <h2 className="text-lg font-semibold">
            {d.account.number} · {d.account.customerName}
          </h2>
          <dl className="grid gap-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="label-caps text-muted-foreground">Balance owing</dt>
              <dd className="text-base font-semibold">{m(d.position.balance)}</dd>
            </div>
            <div>
              <dt className="label-caps text-muted-foreground">Penalty charges standing</dt>
              <dd className="text-base font-semibold">{m(d.position.waivablePenalty)}</dd>
            </div>
            <div>
              <dt className="label-caps text-muted-foreground">Account</dt>
              <dd>
                <Link href={`/accounts/${encodeURIComponent(d.account.number)}`} className="text-primary underline">
                  Open the account
                </Link>{" "}
                to terminate it; an approved write-off counts as the one termination cites.
              </dd>
            </div>
          </dl>
          {d.can.manage && <div><RequestDialog accountId={d.account.id} position={d.position} reasons={d.reasons} currency={d.currency} canWriteOff={d.can.writeOff} /></div>}
          {!d.can.manage && <p className="text-sm text-muted-foreground">You can look at this position but not ask for a write-off.</p>}
        </section>
      )}

      <section aria-label="Requests" className="grid gap-2">
        <h2 className="text-lg font-semibold">{d.account ? "Requests for this account" : "Requests"}</h2>
        <ListFilters filters={[{ param: "kind", label: "Any kind", options: WRITE_OFF_KINDS.map((k) => ({ value: k, label: WRITE_OFF_KIND_LABELS[k] })) }]} />
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Requested</TableHead>
                <TableHead>Account</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>History</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.rows.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                    No requests yet.
                  </TableCell>
                </TableRow>
              ) : (
                d.rows.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="whitespace-nowrap">
                      {formatWhen(r.createdAt, d.locale, d.timeZone, "date")}
                      <span className="block text-xs text-muted-foreground">{person(r.requestedByUserId)}</span>
                    </TableCell>
                    <TableCell>
                      {r.accountNumber ? (
                        <Link href={`/collections/write-offs?account=${encodeURIComponent(r.accountNumber)}`} className="text-primary hover:underline">
                          {r.accountNumber}
                        </Link>
                      ) : (
                        "-"
                      )}
                      <span className="block text-xs text-muted-foreground">{r.customerName}</span>
                    </TableCell>
                    <TableCell>{WRITE_OFF_KIND_LABELS[r.kind]}</TableCell>
                    <TableCell className="text-right">
                      {m(r.amount)}
                      {r.postedAmount !== null && r.postedAmount !== r.amount && <span className="block text-xs text-muted-foreground">Posted {m(r.postedAmount)}</span>}
                    </TableCell>
                    <TableCell>
                      {reasonLabel(r.reasonCode)}
                      <span className="block max-w-56 truncate text-xs text-muted-foreground" title={r.note}>
                        {r.note}
                      </span>
                    </TableCell>
                    <TableCell className="space-y-1">
                      <Badge variant={WRITE_OFF_STATUS_TONES[r.status]}>{WRITE_OFF_STATUS_LABELS[r.status]}</Badge>
                      {r.status === "pending" && (
                        <Link href="/approvals?view=open" className="block text-xs text-primary underline">
                          Approvals
                        </Link>
                      )}
                      {r.status === "approved" && r.lastFailure && <span className="block max-w-56 text-xs text-destructive">{r.lastFailure}</span>}
                      {r.status === "approved" && d.can.manage && <RetryPostDialog id={r.id} />}
                    </TableCell>
                    <TableCell>
                      <details>
                        <summary className="cursor-pointer text-sm text-primary">{r.events.length} events</summary>
                        <ol className="mt-1 grid gap-1 text-xs">
                          {r.events.map((e) => (
                            <li key={e.id}>
                              <span className="font-medium">{WRITE_OFF_EVENT_LABELS[e.kind] ?? e.kind}</span> · {person(e.actorUserId)} · {formatWhen(e.createdAt, d.locale, d.timeZone)}
                              {e.note ? ` · ${e.note}` : ""}
                            </li>
                          ))}
                        </ol>
                      </details>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
        {d.nextOffset !== null && (
          <div className="flex justify-end">
            <Button variant="outline" render={<Link href={`/collections/write-offs?${new URLSearchParams({ ...(one(params.account) ? { account: one(params.account)! } : {}), ...(one(params.kind) ? { kind: one(params.kind)! } : {}), after: String(d.nextOffset) }).toString()}`} />}>
              Next page
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
