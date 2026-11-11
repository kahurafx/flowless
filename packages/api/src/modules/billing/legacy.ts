import type { Transaction } from "@flowless/db";
import { ledgerEntry, ledgerTransaction, type LedgerAccount, type LedgerEntryType } from "@flowless/db/schema/billing";
import { TRPCError } from "@trpc/server";
import { asc, eq, sql } from "drizzle-orm";

/*
 * Shared pieces of the Phase 8 history loaders (Q-03 to Q-07): the cutover window of an account (read from its
 * imported opening balance), the one-pair ledger posting for entries that have no document (opening balances and
 * write-offs) and its mirror, and the derived summary that M5's reconciliation gate reads. Everything is an
 * INSERT; posted money is never updated (NF-22).
 */

export interface LegacyWindow {
  balanceId: string;
  /** The date the opening balance stands at; history must be dated after it. */
  openingDate: string;
  /** The legacy system's cutover; history must not be dated after it. */
  cutoverDate: string;
  /** Signed, positive = the customer owes. */
  amount: bigint;
  /** The legacy system's closing balance at the cutover, when the file gave it. */
  legacyClosing: bigint | null;
}

/** The account's live (not rolled back) imported opening balance, or null. */
export async function legacyWindowOf(tx: Transaction, accountId: string): Promise<LegacyWindow | null> {
  const rows = await tx.execute<{ id: string; opening_date: string; cutover_date: string; amount: string; legacy_closing: string | null }>(sql`
    select b.id, b.opening_date::text as opening_date, b.cutover_date::text as cutover_date, b.amount::text as amount, b.legacy_closing::text as legacy_closing
      from billing.legacy_balance b
     where b.account_id = ${accountId} and b.reverses_balance_id is null
       and not exists (select 1 from billing.legacy_balance x where x.reverses_balance_id = b.id)
     order by b.created_at desc limit 1`);
  const r = rows[0];
  return r ? { balanceId: r.id, openingDate: r.opening_date, cutoverDate: r.cutover_date, amount: BigInt(r.amount), legacyClosing: r.legacy_closing === null ? null : BigInt(r.legacy_closing) } : null;
}

/** History must fall after the opening balance's date and not after the cutover (Q-04, Q-06); the message says what to change. */
export async function assertInLegacyWindow(tx: Transaction, accountId: string, accountLabel: string, date: string, what: string): Promise<LegacyWindow> {
  const w = await legacyWindowOf(tx, accountId);
  const refuse = (message: string) => new TRPCError({ code: "PRECONDITION_FAILED", message });
  if (!w) throw refuse(`Account ${accountLabel} has no opening balance, and history needs one (use 0 for an account that owed nothing): import opening_balances first`);
  if (date <= w.openingDate) {
    throw refuse(
      `${what} is dated ${date}, on or before the opening balance date ${w.openingDate} of account ${accountLabel}, so the opening balance already includes it. Give opening_date as the day before the history starts (an opening balance as at the cutover date leaves no room for history)`,
    );
  }
  if (date > w.cutoverDate) throw refuse(`${what} is dated ${date}, after the cutover date ${w.cutoverDate} of account ${accountLabel}; history stops at the cutover`);
  return w;
}

export interface PairInput {
  organizationId: string;
  accountId: string;
  currency: string;
  entryType: LedgerEntryType;
  effectiveOn: string;
  key: string;
  description: string;
  /** Signed effect on the receivable: positive debits it (the customer owes more). */
  amount: bigint;
  counter: LedgerAccount;
  userId: string;
  sourceRef?: string;
}

/** One sealed two-entry ledger transaction with no document, marked as imported history. Returns its id. */
export async function postImportedPair(tx: Transaction, input: PairInput): Promise<string> {
  if (input.amount === 0n) throw new Error("A zero amount posts nothing");
  const abs = input.amount < 0n ? -input.amount : input.amount;
  const [header] = await tx
    .insert(ledgerTransaction)
    .values({
      organizationId: input.organizationId,
      entryType: input.entryType,
      currency: input.currency,
      entryCount: 2,
      effectiveOn: input.effectiveOn,
      source: "migration",
      sourceRef: input.sourceRef ?? null,
      idempotencyKey: input.key,
      description: input.description,
      createdByUserId: input.userId,
    })
    .returning({ id: ledgerTransaction.id });
  const base = { organizationId: input.organizationId, transactionId: header!.id, currency: input.currency, amount: abs, accountId: input.accountId };
  const receivableSide = input.amount > 0n ? ("debit" as const) : ("credit" as const);
  await tx.insert(ledgerEntry).values([
    { ...base, lineNo: 0, side: receivableSide, ledgerAccount: "receivable" },
    { ...base, lineNo: 1, side: receivableSide === "debit" ? "credit" : "debit", ledgerAccount: input.counter },
  ]);
  return header!.id;
}

/** The mirror of a document-less imported transaction: swapped sides, `reverses_transaction_id`, dated `on`. Idempotent by key. */
export async function reverseImportedPair(tx: Transaction, o: { organizationId: string; transactionId: string; key: string; on: string; reason: string; userId: string }): Promise<string> {
  const [done] = await tx.select({ id: ledgerTransaction.id }).from(ledgerTransaction).where(eq(ledgerTransaction.idempotencyKey, o.key));
  if (done) return done.id;
  const [original] = await tx.select().from(ledgerTransaction).where(eq(ledgerTransaction.id, o.transactionId));
  if (!original) throw new Error("The transaction to reverse does not exist");
  const entries = await tx.select().from(ledgerEntry).where(eq(ledgerEntry.transactionId, o.transactionId)).orderBy(asc(ledgerEntry.lineNo));
  const [header] = await tx
    .insert(ledgerTransaction)
    .values({
      organizationId: o.organizationId,
      entryType: "reversal",
      currency: original.currency,
      entryCount: entries.length,
      effectiveOn: o.on,
      source: "migration",
      reversesTransactionId: original.id,
      idempotencyKey: o.key,
      description: `Import rolled back: ${o.reason}`,
      createdByUserId: o.userId,
    })
    .returning({ id: ledgerTransaction.id });
  await tx.insert(ledgerEntry).values(
    entries.map((e) => ({
      organizationId: o.organizationId,
      transactionId: header!.id,
      lineNo: e.lineNo,
      currency: e.currency,
      side: e.side === "debit" ? ("credit" as const) : ("debit" as const),
      amount: e.amount,
      ledgerAccount: e.ledgerAccount,
      accountId: e.accountId,
    })),
  );
  return header!.id;
}

/** Is this ledger transaction already reversed? */
export async function isReversed(tx: Transaction, transactionId: string): Promise<boolean> {
  const rows = await tx.execute<{ n: number }>(sql`select count(*)::int as n from billing.ledger_transaction where reverses_transaction_id = ${transactionId}`);
  return (rows[0]?.n ?? 0) > 0;
}

export interface LegacyLedgerRow {
  accountId: string;
  /** Imported opening balance, signed (positive = owes). */
  opening: bigint;
  /** Imported invoices (debits less credits of `charge` postings). */
  invoices: bigint;
  /** Imported payments, as a positive amount paid. */
  payments: bigint;
  /** Imported credit notes, debit notes, write-offs and other adjustments, signed (positive = owes more). */
  adjustments: bigint;
  /** Accepted legacy-variance lines in force (Q-06), signed; zero until someone accepts a difference. */
  variances: bigint;
  /** opening + invoices - payments + adjustments + variances. */
  computedClosing: bigint;
  /** The legacy system's closing balance at the cutover, when the opening-balance file gave it. */
  legacyClosing: bigint | null;
  cutoverDate: string | null;
  openingDate: string | null;
}

/**
 * Published read for the reconciliation gate (Q-06, M5): per account, the imported opening balance + invoices - payments +
 * adjustments, computed from the ledger entries marked as imported (transaction source `migration`), leaving out a
 * posting that was reversed together with its reversal. Derived on every call, never stored. `legacyClosing` is what the
 * legacy system said; this module does not decide whether the difference is acceptable.
 */
export async function legacyLedgerSummary(tx: Transaction, filter: { accountIds?: readonly string[] } = {}): Promise<LegacyLedgerRow[]> {
  const ids = filter.accountIds ?? null;
  if (ids && ids.length === 0) return [];
  const only = ids ? sql`and e.account_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})` : sql``;
  const sums = await tx.execute<{ account_id: string; opening: string; invoices: string; payments: string; adjustments: string; variances: string }>(sql`
    select e.account_id,
           coalesce(sum(case when t.entry_type = 'opening_balance' then s.signed end), 0)::text as opening,
           coalesce(sum(case when t.entry_type = 'charge' then s.signed end), 0)::text as invoices,
           coalesce(sum(case when t.entry_type = 'payment' then -s.signed end), 0)::text as payments,
           coalesce(sum(case when t.entry_type in ('adjustment', 'credit', 'write_off') then s.signed end), 0)::text as adjustments,
           coalesce(sum(case when t.entry_type = 'legacy_variance' then s.signed end), 0)::text as variances
      from billing.ledger_entry e
      join billing.ledger_transaction t on t.organization_id = e.organization_id and t.id = e.transaction_id
      cross join lateral (select case e.side when 'debit' then e.amount else -e.amount end as signed) s
     where t.source = 'migration' and e.ledger_account = 'receivable' and t.entry_type <> 'reversal'
       and not exists (select 1 from billing.ledger_transaction r where r.reverses_transaction_id = t.id)
       ${only}
     group by e.account_id`);
  const windows = await tx.execute<{ account_id: string; opening_date: string; cutover_date: string; legacy_closing: string | null; amount: string }>(sql`
    select b.account_id, b.opening_date::text as opening_date, b.cutover_date::text as cutover_date, b.legacy_closing::text as legacy_closing, b.amount::text as amount
      from billing.legacy_balance b
     where b.reverses_balance_id is null and not exists (select 1 from billing.legacy_balance x where x.reverses_balance_id = b.id)
       ${ids ? sql`and b.account_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})` : sql``}`);
  const byAccount = new Map<string, LegacyLedgerRow>();
  for (const w of windows) {
    byAccount.set(w.account_id, { accountId: w.account_id, opening: 0n, invoices: 0n, payments: 0n, adjustments: 0n, variances: 0n, computedClosing: 0n, legacyClosing: w.legacy_closing === null ? null : BigInt(w.legacy_closing), cutoverDate: w.cutover_date, openingDate: w.opening_date });
  }
  for (const s of sums) {
    const row = byAccount.get(s.account_id) ?? { accountId: s.account_id, opening: 0n, invoices: 0n, payments: 0n, adjustments: 0n, variances: 0n, computedClosing: 0n, legacyClosing: null, cutoverDate: null, openingDate: null };
    row.opening = BigInt(s.opening);
    row.invoices = BigInt(s.invoices);
    row.payments = BigInt(s.payments);
    row.adjustments = BigInt(s.adjustments);
    row.variances = BigInt(s.variances);
    byAccount.set(s.account_id, row);
  }
  for (const row of byAccount.values()) row.computedClosing = row.opening + row.invoices - row.payments + row.adjustments + row.variances;
  return [...byAccount.values()].sort((a, b) => a.accountId.localeCompare(b.accountId));
}

/** Imported adjustments still in force, with the Q-07 reason marker, for review (a reason-unknown list). */
export async function legacyAdjustments(tx: Transaction, filter: { accountId?: string; reasonUnknown?: boolean } = {}) {
  const rows = await tx.execute<{ id: string; account_id: string; adjustment_type: string; reason: string | null; reason_source: string; amount: string; effective_on: string; legacy_id: string }>(sql`
    select a.id, a.account_id, a.adjustment_type, a.reason, a.reason_source, a.amount::text as amount, a.effective_on::text as effective_on, a.legacy_id
      from billing.legacy_adjustment a
     where not exists (select 1 from billing.ledger_transaction r where r.reverses_transaction_id = a.transaction_id)
       ${filter.accountId ? sql`and a.account_id = ${filter.accountId}` : sql``}
       ${filter.reasonUnknown ? sql`and a.reason_source = 'unknown'` : sql``}
     order by a.effective_on, a.id`);
  return rows.map((r) => ({ id: r.id, accountId: r.account_id, type: r.adjustment_type, reason: r.reason, reasonSource: r.reason_source, reasonUnknown: r.reason_source === "unknown", amount: BigInt(r.amount), effectiveOn: r.effective_on, legacyId: r.legacy_id }));
}
