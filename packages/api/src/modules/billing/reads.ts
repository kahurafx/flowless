import type { Transaction } from "@flowless/db";
import { document } from "@flowless/db/schema/billing";
import { pairMarksIn, statementLineType, type StatementLineType } from "@flowless/shared-types";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { documentById, linesOf } from "./post";
import { toDocumentDto, toLineDto } from "./present";
import { organizationCurrency } from "./usage";

/*
 * Derived reads (I-2, B-11): the balance, the statement and its running total are computed
 * from ledger entries when asked and never stored. The customer's balance is receivable
 * debits minus credits, so a positive balance is what the customer owes.
 */

const NO_ACCOUNT = "00000000-0000-0000-0000-000000000000";

/** SQL true when `date` falls in one of the periods (`validTo` exclusive, null = still running); false for none. */
export function periodsPredicate(date: ReturnType<typeof sql>, periods: readonly { validFrom: string; validTo: string | null }[]) {
  if (periods.length === 0) return sql`false`;
  return sql.join(
    periods.map((p) => (p.validTo ? sql`(${date} >= ${p.validFrom}::date and ${date} < ${p.validTo}::date)` : sql`(${date} >= ${p.validFrom}::date)`)),
    sql` or `,
  );
}

const SIGNED = sql`case e.side when 'debit' then e.amount else -e.amount end`;

/** What the account owes, optionally as of a date (by the date postings count for). */
export async function accountBalance(tx: Transaction, accountId: string, asOf?: string) {
  const rows = await tx.execute<{ balance: string | null }>(sql`
    select sum(${SIGNED})::text as balance
      from billing.ledger_entry e
      join billing.ledger_transaction t on t.organization_id = e.organization_id and t.id = e.transaction_id
     where e.account_id = ${accountId} and e.ledger_account = 'receivable'
       ${asOf ? sql`and t.effective_on <= ${asOf}` : sql``}`);
  return { accountId, currency: await organizationCurrency(tx), balance: BigInt(rows[0]?.balance ?? "0"), asOf: asOf ?? null };
}

export interface StatementRow {
  transactionId: string;
  effectiveOn: string;
  postedAt: Date;
  entryType: string;
  documentId: string | null;
  documentKind: string | null;
  documentNumber: string | null;
  description: string | null;
  /** Debit (owes more) positive, credit negative. */
  amount: bigint;
  /** The balance after this row, over the account's whole history in posting order. */
  runningBalance: bigint;
  /** B-17: the typed line (invoice, payment, adjustment, credit note, debit note, transfer, reversal, correction). */
  lineType: StatementLineType;
  /** The row's own key (document id, else transaction id) and the key of the row it offsets, if any. */
  key: string;
  linkedTo: string | null;
  /** The document this row's document replaces (a re-bill): a linked pair too, but it stays visible to the customer. */
  replacesDocumentId: string | null;
  /** Set when this row is the original of an offset or the offset itself; `settled` pairs net to zero, are wholly among these items and collapse in the customer view. */
  pair: { pairId: string; role: "original" | "offset"; settled: boolean } | null;
  /** The posted document's own facts, so a row of any age is described without listing documents. */
  periodFrom: string | null;
  periodTo: string | null;
  finalBill: boolean;
  /** A reversal document has voided this row's document. */
  reversed: boolean;
  /** The document this row's document reverses. */
  reverses: { id: string; number: string } | null;
}

/**
 * The statement: one row per ledger transaction that moved the receivable, in posting order
 * (effective date, then time written). The running total and the linked pairs are found over the
 * account's whole history before `from`, `to`, `periods` and the page narrow what is returned, so a
 * window starts from the right balance and never hides one half of a pair. `openingBalance` is the
 * balance before the first row returned, or before `from` when there is none. With dates and no rows
 * the balance did not move, so `closingBalance` equals it; it is null only for an undated statement
 * without postings or a page past the end. `truncated`: more rows follow the last one returned.
 */
export async function accountStatement(
  tx: Transaction,
  accountId: string,
  window: {
    from?: string;
    to?: string;
    limit: number;
    offset: number;
    /** Only rows belonging to these date ranges (the portal's held periods; `validTo` exclusive). A row belongs on its document's service start, else its effective date. */
    periods?: readonly { validFrom: string; validTo: string | null }[];
  },
) {
  const rows = await tx.execute<{
    transaction_id: string;
    effective_on: string;
    posted_at: Date | string;
    entry_type: string;
    document_id: string | null;
    document_kind: string | null;
    document_number: string | null;
    description: string | null;
    amount: string;
    running: string;
    related: string | null;
    reverses: string | null;
    reverses_number: string | null;
    replaces: string | null;
    reverses_txn_doc: string | null;
    reverses_txn: string | null;
    correction: boolean;
    period_from: string | null;
    period_to: string | null;
    final_bill: boolean;
    reversed: boolean;
    held: boolean;
  }>(sql`
    with moves as (
      select t.id as transaction_id, t.effective_on::text as effective_on, t.posted_at, t.entry_type, t.document_id, t.description,
             sum(${SIGNED}) as amount
        from billing.ledger_entry e
        join billing.ledger_transaction t on t.organization_id = e.organization_id and t.id = e.transaction_id
       where e.account_id = ${accountId} and e.ledger_account = 'receivable'
       group by t.id
    ), running as (
      select m.*, sum(m.amount) over (order by m.effective_on, m.posted_at, m.transaction_id) as running from moves m
    )
    select r.transaction_id, r.effective_on, r.posted_at, r.entry_type, r.document_id, d.kind as document_kind, d.number as document_number,
           r.description, r.amount::text as amount, r.running::text as running,
           d.related_document_id::text as related, d.reverses_document_id::text as reverses, d.replaces_document_id::text as replaces,
           (select x.number from billing.document x where x.id = d.reverses_document_id) as reverses_number,
           rd.document_id::text as reverses_txn_doc, lt.reverses_transaction_id::text as reverses_txn,
           coalesce(d.idempotency_key like 'correction:%', false) as correction,
           d.period_from::text as period_from, d.period_to::text as period_to, coalesce(d.final_bill, false) as final_bill,
           exists (select 1 from billing.document x where x.reverses_document_id = d.id) as reversed,
           ${window.periods ? sql`(${periodsPredicate(sql`coalesce(d.period_from, r.effective_on::date)`, window.periods)})` : sql`true`} as held
      from running r left join billing.document d on d.id = r.document_id
      left join billing.ledger_transaction lt on lt.id = r.transaction_id
      left join billing.ledger_transaction rd on rd.id = lt.reverses_transaction_id
     order by r.effective_on, r.posted_at, r.transaction_id`);
  const history = rows.map((r) => ({
    row: r,
    key: r.document_id ?? r.transaction_id,
    amount: BigInt(r.amount),
    linkedTo: r.reverses ?? r.related ?? r.reverses_txn_doc ?? r.reverses_txn,
  }));
  const matching = history.filter(({ row }) => row.held && (!window.from || row.effective_on >= window.from) && (!window.to || row.effective_on <= window.to));
  const shown = matching.slice(window.offset, window.offset + window.limit);
  const marks = pairMarksIn(history, new Set(shown.map((r) => r.key)));
  const items: StatementRow[] = shown.map(({ row: r, key, amount, linkedTo }) => ({
    lineType: statementLineType({ entryType: r.entry_type, documentKind: r.document_kind, correction: r.correction }),
    key,
    linkedTo,
    replacesDocumentId: r.replaces,
    pair: marks.get(key) ?? null,
    periodFrom: r.period_from,
    periodTo: r.period_to,
    finalBill: r.final_bill,
    reversed: r.reversed,
    reverses: r.reverses && r.reverses_number ? { id: r.reverses, number: r.reverses_number } : null,
    transactionId: r.transaction_id,
    effectiveOn: r.effective_on,
    postedAt: new Date(r.posted_at),
    entryType: r.entry_type,
    documentId: r.document_id,
    documentKind: r.document_kind,
    documentNumber: r.document_number,
    description: r.description,
    amount,
    runningBalance: BigInt(r.running),
  }));
  const first = items[0];
  const before = window.from ? history.filter(({ row }) => row.effective_on < window.from!).at(-1) : undefined;
  const openingBalance = first ? first.runningBalance - first.amount : BigInt(before?.row.running ?? "0");
  const unmoved = (window.from || window.to) && matching.length === 0 ? openingBalance : null;
  return {
    accountId,
    currency: await organizationCurrency(tx),
    openingBalance,
    closingBalance: items.at(-1)?.runningBalance ?? unmoved,
    truncated: matching.length > window.offset + window.limit,
    items,
  };
}

/** A document with its lines and its links, as the office sees it. */
export async function documentWithLines(tx: Transaction, id: string) {
  const d = await documentById(tx, id);
  const lines = await linesOf(tx, id);
  const [reversedBy] = await tx.select({ id: document.id }).from(document).where(eq(document.reversesDocumentId, id));
  const [replacedBy] = await tx.select({ id: document.id }).from(document).where(eq(document.replacesDocumentId, id));
  const notes = await tx.select({ id: document.id, kind: document.kind, number: document.number, total: document.total }).from(document).where(eq(document.relatedDocumentId, id));
  return { ...toDocumentDto(d), lines: lines.map(toLineDto), reversedByDocumentId: reversedBy?.id ?? null, replacedByDocumentId: replacedBy?.id ?? null, notes };
}

export async function listDocuments(tx: Transaction, filter: { accountId?: string | undefined; accountIds?: string[] | undefined; kind?: (typeof document.$inferSelect)["kind"] | undefined; before?: Date | undefined; limit: number }) {
  const rows = await tx
    .select()
    .from(document)
    .where(and(filter.accountId ? eq(document.accountId, filter.accountId) : undefined, filter.accountIds ? inArray(document.accountId, filter.accountIds.length ? filter.accountIds : [NO_ACCOUNT]) : undefined, filter.kind ? eq(document.kind, filter.kind) : undefined, filter.before ? lt(document.createdAt, filter.before) : undefined))
    .orderBy(desc(document.createdAt), desc(document.id))
    .limit(filter.limit);
  return rows.map(toDocumentDto);
}
