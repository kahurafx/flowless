import type { Transaction } from "@flowless/db";
import { collapsePairs, type StatementLineType } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import type { HeldPeriod } from "../accounts";
import { agingFrom } from "./reports";
import { openDocumentsSql } from "./open-items";
import { linesOf } from "./post";
import { accountStatement, periodsPredicate } from "./reads";
import { organizationCurrency, todayOf } from "./usage";

/*
 * Billing's published reads for the customer portal (U-04, B-11, B-17). Every read takes the viewer's
 * account scopes (the accounts their customers hold or held and the periods they held them, from
 * Accounts' `portalAccounts`) and returns nothing outside them: an account that is not in the scopes
 * is not found, and within an account only the viewer's own periods show, so a former holder sees
 * their own bills and a new holder never sees the previous holder's. A document belongs to the day its
 * service period starts (else the day it was issued), a ledger row to the same day of its document
 * (else its effective date). Balances, running totals and ageing are derived from the ledger and
 * open items when asked; nothing is stored. Money is bigint minor units. Staff-only fields (internal
 * notes, who created it, tariff and calculation detail, ledger ids) are never returned.
 */

export interface PortalAccountScope {
  accountId: string;
  /** The periods the viewer's customers held the account (`validTo` exclusive; null while it still holds it). */
  periods: readonly HeldPeriod[];
  /** The viewer's customers that held it. A document billed to another customer is never shown. */
  customerIds: readonly string[];
}

export const INVOICE_STATUSES = ["paid", "unpaid", "partly_paid", "overdue", "credit", "voided"] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export interface PortalInvoice {
  id: string;
  accountId: string;
  kind: "invoice" | "credit_note" | "debit_note";
  number: string;
  issuedOn: string;
  dueOn: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  currency: string;
  total: bigint;
  /** What is still owed on it (derived from payment allocations and credit notes). */
  outstanding: bigint;
  status: InvoiceStatus;
  /** An invoice brought over from the previous system. */
  legacy: boolean;
}

export interface PortalInvoiceLine {
  position: number;
  type: string;
  description: string;
  units: string | null;
  rate: bigint | null;
  amount: bigint;
  serviceFrom: string | null;
  serviceTo: string | null;
}

type InvoiceRow = {
  id: string;
  account_id: string;
  kind: PortalInvoice["kind"];
  number: string;
  issued_on: string;
  due_on: string | null;
  period_from: string | null;
  period_to: string | null;
  currency: string;
  total: string;
  open: string | null;
  source: string;
  voided: boolean;
  overdue: boolean;
};

function present(r: InvoiceRow): PortalInvoice {
  const total = BigInt(r.total);
  const outstanding = r.voided ? 0n : BigInt(r.open ?? "0");
  const status: InvoiceStatus = r.voided ? "voided" : r.kind === "credit_note" ? "credit" : outstanding <= 0n ? "paid" : r.overdue ? "overdue" : outstanding < total ? "partly_paid" : "unpaid";
  return {
    id: r.id,
    accountId: r.account_id,
    kind: r.kind,
    number: r.number,
    issuedOn: r.issued_on,
    dueOn: r.due_on,
    periodFrom: r.period_from,
    periodTo: r.period_to,
    currency: r.currency,
    total,
    outstanding,
    status,
    legacy: r.source === "migration",
  };
}

/** The visible documents of one account: its own periods, none billed to another customer, no reversal documents. */
function visibleOf(scope: PortalAccountScope) {
  const mine = scope.customerIds.length ? sql.join(scope.customerIds.map((c) => sql`${c}::uuid`), sql`, `) : sql`null::uuid`;
  return sql`d.account_id = ${scope.accountId} and d.kind in ('invoice', 'credit_note', 'debit_note')
    and (d.customer_id is null or d.customer_id in (${mine}))
    and (${periodsPredicate(sql`coalesce(d.period_from, d.issued_on)`, scope.periods)})`;
}

const columns = (today: string) => sql`d.id, d.account_id, d.kind, d.number, d.issued_on::text as issued_on, d.due_on::text as due_on, d.period_from::text as period_from,
  d.period_to::text as period_to, d.currency, d.total::text as total, od.open::text as open, d.source,
  exists (select 1 from billing.document r where r.organization_id = d.organization_id and r.reverses_document_id = d.id) as voided,
  (d.kind <> 'credit_note' and coalesce(d.due_on, d.issued_on) < ${today}::date) as overdue`;

/**
 * The viewer's bills (invoices, debit notes and credit notes), newest first (by the start of the service period). A voided invoice is left out
 * (it nets to nothing with its reversal, as in the customer statement); its replacement is listed.
 */
export async function customerInvoices(tx: Transaction, scopes: readonly PortalAccountScope[], options: { accountId?: string; limit: number; offset: number }): Promise<PortalInvoice[]> {
  const rows: InvoiceRow[] = [];
  const today = await todayOf(tx);
  for (const scope of scopes) {
    if (options.accountId && scope.accountId !== options.accountId) continue;
    if (scope.periods.length === 0) continue;
    rows.push(
      ...(await tx.execute<InvoiceRow>(sql`
        select ${columns(today)}
          from billing.document d left join ${openDocumentsSql(null, scope.accountId)} on od.document_id = d.id
         where ${visibleOf(scope)}
           and not exists (select 1 from billing.document r where r.organization_id = d.organization_id and r.reverses_document_id = d.id)
         order by coalesce(d.period_from, d.issued_on) desc, d.issued_on desc, d.number desc limit ${options.offset + options.limit}`)),
    );
  }
  return rows
    .map(present)
    .sort((a, b) => (b.periodFrom ?? b.issuedOn).localeCompare(a.periodFrom ?? a.issuedOn) || b.issuedOn.localeCompare(a.issuedOn) || b.number.localeCompare(a.number))
    .slice(options.offset, options.offset + options.limit);
}

export interface PortalInvoiceDetail extends PortalInvoice {
  lines: PortalInvoiceLine[];
  /** The bill this credit or debit note corrects, when the viewer can see it. */
  relatedNumber: string | null;
}

/** One bill with its lines, or null when it is not one of the viewer's (a voided bill is still found by its id). */
export async function customerInvoice(tx: Transaction, scopes: readonly PortalAccountScope[], documentId: string): Promise<PortalInvoiceDetail | null> {
  const [header] = await tx.execute<{ account_id: string }>(sql`select d.account_id from billing.document d where d.id = ${documentId}::uuid`);
  const scope = header && scopes.find((s) => s.accountId === header.account_id);
  if (!scope) return null;
  const [row] = await tx.execute<InvoiceRow & { related_number: string | null }>(sql`
    select ${columns(await todayOf(tx))}, (select x.number from billing.document x where x.id = d.related_document_id) as related_number
      from billing.document d left join ${openDocumentsSql(null, scope.accountId)} on od.document_id = d.id
     where d.id = ${documentId}::uuid and ${visibleOf(scope)}`);
  if (!row) return null;
  const lines = await linesOf(tx, documentId);
  return {
    ...present(row),
    relatedNumber: row.related_number,
    lines: lines.map((l) => ({
      position: l.position,
      type: l.lineType,
      description: l.description,
      units: l.quantity,
      rate: l.unitRate,
      amount: l.amount,
      serviceFrom: l.serviceFrom,
      serviceTo: l.serviceTo,
    })),
  };
}

export interface PortalStatementRow {
  date: string;
  type: StatementLineType;
  /** A plain label ("Invoice INV-000012", "Payment"); the ledger's free-text description is staff's. */
  label: string;
  documentId: string | null;
  documentNumber: string | null;
  /** Debit (the customer owes more) positive, credit negative. */
  amount: bigint;
  /** The account's balance after this row, computed over the account's whole ledger in posting order. */
  runningBalance: bigint;
}

const LABELS: Record<StatementLineType, string> = {
  invoice: "Invoice",
  payment: "Payment",
  adjustment: "Adjustment",
  credit_note: "Credit note",
  debit_note: "Debit note",
  transfer: "Balance transferred",
  reversal: "Reversal",
  correction: "Correction",
};

/**
 * The account's statement for the viewer: the rows of their periods (settled pairs, such as a voided bill and its
 * reversal, collapsed away), with the running total derived from the ledger entries. The opening balance is what the
 * account owed before the first row shown; the running total is the account's own, so it equals Billing's balance.
 * Dates with no row have a balance only when `from` falls in a held period; otherwise both balances are null, because
 * what the account owed outside their time is not theirs to see. `truncated`: there were more postings than one
 * statement holds, so the newest are missing.
 */
export async function customerStatement(tx: Transaction, scope: PortalAccountScope, window: { from?: string; to?: string }) {
  const statement = await accountStatement(tx, scope.accountId, { limit: 5000, offset: 0, periods: scope.periods, ...window });
  const rows = collapsePairs(statement.items);
  const items: PortalStatementRow[] = rows.map((r) => ({
    date: r.effectiveOn,
    type: r.lineType,
    label: r.documentNumber ? `${LABELS[r.lineType]} ${r.documentNumber}` : LABELS[r.lineType],
    documentId: r.documentId,
    documentNumber: r.documentNumber,
    amount: r.amount,
    runningBalance: r.runningBalance,
  }));
  const { from } = window;
  const known = statement.items.length > 0 || (from !== undefined && scope.periods.some((p) => from >= p.validFrom && (p.validTo === null || from < p.validTo)));
  return {
    accountId: scope.accountId,
    currency: statement.currency,
    openingBalance: known ? statement.openingBalance : null,
    closingBalance: known ? statement.closingBalance : null,
    truncated: statement.truncated,
    items,
  };
}

export const AGEING_BUCKETS = ["0-30", "31-60", "61-90", "90+"] as const;

export interface PortalAccountPosition {
  accountId: string;
  currency: string;
  /** What the account owes (negative: in credit), derived from the ledger. */
  balance: bigint;
  /** The part of it that is past due: open bills whose due date has come, never more than the balance. */
  dueNow: bigint;
  ageing: Record<(typeof AGEING_BUCKETS)[number], bigint>;
  /** The date the figures are as of: today for the current holder, the last day of their time for a former holder. */
  asOf: string;
}

const dayBefore = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/**
 * Balance, due now and ageing of one account for the viewer. A holder who still holds the account sees today's
 * figures; a former holder sees them as of the day before the next holder took over.
 */
export async function customerAccountPosition(tx: Transaction, scope: PortalAccountScope): Promise<PortalAccountPosition> {
  const open = scope.periods.find((p) => p.validTo === null);
  const last = [...scope.periods].sort((a, b) => (a.validTo ?? "9999").localeCompare(b.validTo ?? "9999")).at(-1);
  const asOf = open || !last?.validTo ? null : dayBefore(last.validTo);
  const today = await todayOf(tx);
  const horizon = asOf ?? today;
  const [bal] = await tx.execute<{ balance: string | null; due: string | null }>(sql`
    select (select sum(case e.side when 'debit' then e.amount else -e.amount end)
              from billing.ledger_entry e join billing.ledger_transaction t on t.organization_id = e.organization_id and t.id = e.transaction_id
             where e.account_id = ${scope.accountId} and e.ledger_account = 'receivable' and t.effective_on <= ${horizon}::date)::text as balance,
           (select sum(od.open) from ${openDocumentsSql(asOf, scope.accountId)} where od.open > 0 and coalesce(od.due_on, od.issued_on) <= ${horizon}::date)::text as due`);
  const balance = BigInt(bal?.balance ?? "0");
  const due = BigInt(bal?.due ?? "0");
  const ageing = { "0-30": 0n, "31-60": 0n, "61-90": 0n, "90+": 0n };
  const buckets = await tx.execute<{ bucket: keyof typeof ageing; outstanding: string }>(
    sql`select ag.bucket, sum(ag.outstanding)::text as outstanding from ${agingFrom({ asOf: asOf ?? undefined, today })} where ag.account_id = ${scope.accountId} group by ag.bucket`,
  );
  for (const b of buckets) ageing[b.bucket] = BigInt(b.outstanding);
  return {
    accountId: scope.accountId,
    currency: await organizationCurrency(tx),
    balance,
    dueNow: balance <= 0n ? 0n : due < balance ? due : balance,
    ageing,
    asOf: horizon,
  };
}
