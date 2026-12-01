import Link from "next/link";
import { MoneyText } from "@/components/money-text";
import { PdfLinks } from "@/components/pdf-links";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { getAccountStatement } from "@/data/billing";
import { formatWhen } from "@/lib/dates";
import { asMoney, balanceSummary, documentHref, formatDay } from "@/lib/billing-view";
import { dateInputValue, STAFF_STATEMENT_PARAMS, STATEMENT_RANGE_PROBLEM, staffStatementQuery, statementRange } from "@/lib/statement-range";
import { Section } from "./account-sections";
import { RequestNoteDialog } from "./billing-dialogs";
import { StatementTable } from "./statement-table";

export { documentHref };

const APPROVAL_TONE = { pending: "warning", approved: "success", rejected: "destructive", cancelled: "outline" } as const;
const APPROVAL_TEXT = { pending: "Pending", approved: "Approved", rejected: "Rejected", cancelled: "Withdrawn" } as const;

/**
 * The account's balance and statement (B-11, B-17), derived from the ledger by Billing, for the dates in the
 * query. Hidden detail, clear empty states.
 */
export async function StatementSection({ account, searchParams }: { account: { id: string; number: string }; searchParams: PageProps<"/accounts/[number]">["searchParams"] }) {
  const query = await searchParams;
  const typedFrom = query[STAFF_STATEMENT_PARAMS.from];
  const typedTo = query[STAFF_STATEMENT_PARAMS.to];
  const range = statementRange(typedFrom, typedTo);
  // Dates that cannot be used still leave the balance and the requests to show; only the postings are held back.
  const { access, data } = await getAccountStatement(account.id, range.problem ? {} : range);
  const { locale, timeZone, currency } = access;

  if (!data) {
    return (
      <Section id="statement" title="Statement">
        <p className="text-sm text-muted-foreground">
          {access.state === "unlicensed"
            ? "Billing is not licensed for this organization, so accounts hold no ledger. Terminating an account asks you to confirm that nothing is owing."
            : "You do not have access to billing, so the balance and statement are not shown."}
        </p>
      </Section>
    );
  }

  const owed = data.balance.balance;
  const summary = balanceSummary(owed);
  const { statement } = data;
  const ranged = !range.problem && Boolean(range.from || range.to);
  const page = `/accounts/${encodeURIComponent(account.number)}`;
  const lastShown = statement.items.at(-1)?.effectiveOn;
  return (
    <Section
      id="statement"
      title="Statement"
      aside={
        <div className="flex flex-wrap items-center gap-2">
          {access.canExceptions && (
            <Link href="/exceptions/queue?type=UNBILLED_ACCOUNT" className="text-xs text-primary hover:underline">
              Held bills in the exception queue
            </Link>
          )}
          {access.canAdjust && <RequestNoteDialog accountId={account.id} currency={currency} />}
        </div>
      }
    >
      <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm">
        <div>
          <dt className="text-xs text-muted-foreground">{summary.label}</dt>
          <dd className="text-2xl font-semibold">
            <MoneyText value={asMoney(owed, data.balance.currency)} locale={locale} tone="plain" />
          </dd>
        </div>
        {ranged && (
          <>
            <div>
              <dt className="text-xs text-muted-foreground">{range.from ? `Balance before ${formatDay(range.from, locale)}` : "Opening balance"}</dt>
              <dd>
                <MoneyText value={asMoney(statement.openingBalance, data.balance.currency)} locale={locale} tone="plain" />
              </dd>
            </div>
            {statement.closingBalance !== null && (
              <div>
                <dt className="text-xs text-muted-foreground">
                  {statement.truncated ? "Balance after the last posting shown" : range.to ? `Balance at the end of ${formatDay(range.to, locale)}` : "Closing balance"}
                </dt>
                <dd>
                  <MoneyText value={asMoney(statement.closingBalance, data.balance.currency)} locale={locale} tone="plain" />
                </dd>
              </div>
            )}
          </>
        )}
      </dl>

      {/* A plain GET form: the dates live in the address, and the anchor brings the reader back here. Remounts when they change. */}
      <form key={`${dateInputValue(typedFrom)}:${dateInputValue(typedTo)}`} method="get" action={`${page}#statement`} className="flex flex-wrap items-end gap-2">
        <div className="grid gap-1">
          <Label htmlFor="statement-from">From</Label>
          <Input id="statement-from" type="date" name={STAFF_STATEMENT_PARAMS.from} defaultValue={dateInputValue(typedFrom)} aria-invalid={range.problem ? true : undefined} className="w-auto" />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="statement-to">To</Label>
          <Input id="statement-to" type="date" name={STAFF_STATEMENT_PARAMS.to} defaultValue={dateInputValue(typedTo)} aria-invalid={range.problem ? true : undefined} className="w-auto" />
        </div>
        <Button type="submit" variant="outline">
          Show dates
        </Button>
        {(ranged || range.problem) && (
          <Button variant="ghost" render={<Link href={`${page}#statement`} />}>
            All dates
          </Button>
        )}
      </form>

      {range.problem ? (
        <p role="alert" className="text-sm text-destructive">
          {STATEMENT_RANGE_PROBLEM[range.problem]}
        </p>
      ) : (
        <>
          {access.staffPdf && (
            <div className="flex flex-wrap items-center gap-2">
              <PdfLinks href={`${page}/statement/pdf${staffStatementQuery(range)}`} size="sm" />
              <span className="text-xs text-muted-foreground">The PDF is the customer view{ranged ? " of these dates" : ""}.</span>
            </div>
          )}

          <StatementTable
            items={statement.items}
            currency={data.balance.currency}
            locale={locale}
            accountNumber={account.number}
            empty={ranged ? "No postings in these dates." : "Nothing has been posted to this account yet."}
          />
          {statement.truncated && lastShown && (
            <p role="status" className="text-sm text-muted-foreground">
              Only the oldest {statement.items.length} postings {ranged ? "of these dates " : ""}are shown: later ones are left out.{" "}
              {lastShown !== range.from ? (
                <Link href={`${page}${staffStatementQuery({ from: lastShown, to: range.to })}#statement`} className="text-primary hover:underline">
                  Show from {formatDay(lastShown, locale)}
                </Link>
              ) : (
                "Choose a later start date to see them."
              )}
            </p>
          )}
        </>
      )}

      {data.adjustments.length > 0 && (
        <div className="grid gap-2">
          <h3 className="text-sm font-medium">Credit and debit note requests</h3>
          <ul className="grid gap-1 text-sm">
            {data.adjustments.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-2">
                <Badge variant={APPROVAL_TONE[a.status]}>{APPROVAL_TEXT[a.status]}</Badge>
                <span>{a.kind === "debit_note" ? "Debit note" : "Credit note"}</span>
                {a.amount !== null && <MoneyText value={asMoney(a.amount, data.balance.currency)} locale={locale} tone="plain" />}
                <span className="text-muted-foreground">
                  {a.reason}, asked {formatWhen(a.requestedAt, locale, timeZone, "date")}
                </span>
                <Link href={a.status === "pending" ? "/approvals?view=open" : "/approvals?view=closed"} className="text-xs text-primary hover:underline">
                  Approvals
                </Link>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">An approved request is issued as a note citing it; the note then appears on the statement.</p>
        </div>
      )}
    </Section>
  );
}
