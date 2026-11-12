import type { Transaction } from "@flowless/db";
import { sql } from "drizzle-orm";
import { openDocumentsSql } from "./open-items";

/*
 * Billing's published reads for Collections (D-01, D-02). Read only, derived on every call from the ledger and
 * the documents, scoped by the caller's transaction, nothing stored.
 */

export interface OverdueArrears {
  accountId: string;
  /** The category of the account's newest invoice, when it has one (opaque Tariffs id). */
  categoryId: string | null;
  /** What the account owes in all (receivable balance), always positive here. */
  balance: bigint;
  /**
   * Overdue on invoices and debit notes Flowless issued: open amount of documents whose due date (the issue date
   * when it has none) is before `asOf`, never more than the balance (unallocated credit can leave old documents
   * open while the customer owes nothing).
   */
  nativeOverdue: bigint;
  /** The oldest of those due dates. */
  nativeOldestDueOn: string | null;
  /**
   * What remains of the balance after the native documents, kept apart because it comes from imported legacy
   * history: imported invoices, the imported opening balance and imported adjustments (less any unallocated credit).
   * Zero when the account has none. All of it is past due by definition (it predates the cutover).
   */
  importedBalance: bigint;
  /** The oldest open imported invoice's due date, else the cutover date of the account's imported opening balance. */
  importedOldestDueOn: string | null;
}

/**
 * Accounts with a positive balance and something overdue, split into native and imported arrears, in account id
 * order after `after`. One grouped query: never call it per account. `accountIds` narrows the set.
 */
export async function overdueArrears(tx: Transaction, filter: { asOf: string; accountIds?: readonly string[]; after?: string | null; limit?: number }): Promise<OverdueArrears[]> {
  if (filter.accountIds && filter.accountIds.length === 0) return [];
  const only = filter.accountIds ? sql`and b.account_id in (${sql.join(filter.accountIds.map((i) => sql`${i}`), sql`, `)})` : sql``;
  const after = filter.after ? sql`and b.account_id > ${filter.after}::uuid` : sql``;
  const limit = filter.limit ? sql`limit ${filter.limit}` : sql``;
  const rows = await tx.execute<{
    account_id: string;
    category_id: string | null;
    balance: string;
    native_overdue: string;
    native_oldest: string | null;
    imported_balance: string;
    imported_oldest: string | null;
  }>(sql`
    with bal as (
      select e.account_id, sum(case e.side when 'debit' then e.amount else -e.amount end) as balance
        from billing.ledger_entry e
       where e.ledger_account = 'receivable' and e.account_id is not null
       group by e.account_id
    ), docs as (
      select od.account_id,
             coalesce(sum(od.open) filter (where od.source <> 'migration'), 0) as native_open,
             coalesce(sum(od.open) filter (where od.source <> 'migration' and coalesce(od.due_on, od.issued_on) < ${filter.asOf}::date), 0) as native_overdue,
             min(coalesce(od.due_on, od.issued_on)) filter (where od.source <> 'migration' and coalesce(od.due_on, od.issued_on) < ${filter.asOf}::date) as native_oldest,
             min(coalesce(od.due_on, od.issued_on)) filter (where od.source = 'migration') as imported_oldest,
             (array_agg(od.category_id order by od.issued_on desc, od.created_at desc) filter (where od.category_id is not null))[1] as category_id
        from ${openDocumentsSql(null)}
       where od.open > 0
       group by od.account_id
    )
    select b.account_id, d.category_id, b.balance::text as balance,
           least(coalesce(d.native_overdue, 0), b.balance)::text as native_overdue,
           d.native_oldest::text as native_oldest,
           greatest(0, b.balance - coalesce(d.native_open, 0))::text as imported_balance,
           coalesce(d.imported_oldest, (
             select lb.cutover_date from billing.legacy_balance lb
              where lb.account_id = b.account_id and lb.reverses_balance_id is null
                and not exists (select 1 from billing.legacy_balance x where x.reverses_balance_id = lb.id)
              order by lb.created_at desc limit 1))::text as imported_oldest
      from bal b
      left join docs d on d.account_id = b.account_id
     where b.balance > 0 ${only} ${after}
       and (coalesce(d.native_overdue, 0) > 0 or b.balance - coalesce(d.native_open, 0) > 0)
     order by b.account_id
     ${limit}`);
  return rows.map((r) => ({
    accountId: r.account_id,
    categoryId: r.category_id,
    balance: BigInt(r.balance),
    nativeOverdue: BigInt(r.native_overdue),
    nativeOldestDueOn: r.native_oldest,
    importedBalance: BigInt(r.imported_balance),
    importedOldestDueOn: r.imported_oldest,
  }));
}

export interface PaymentReceived {
  accountId: string;
  /** Effective date of the payment. */
  effectiveOn: string;
  amount: bigint;
}

/**
 * Payments received on these accounts from `from` (inclusive): the `payment` ledger postings that have not been
 * reversed, so a payment that bounced stops counting. Amounts are positive minor units, oldest first.
 */
export async function paymentsReceived(tx: Transaction, filter: { accountIds: readonly string[]; from: string }): Promise<PaymentReceived[]> {
  if (filter.accountIds.length === 0) return [];
  const rows = await tx.execute<{ account_id: string; effective_on: string; amount: string }>(sql`
    select e.account_id, t.effective_on::text as effective_on, sum(case e.side when 'credit' then e.amount else -e.amount end)::text as amount
      from billing.ledger_entry e
      join billing.ledger_transaction t on t.organization_id = e.organization_id and t.id = e.transaction_id
     where t.entry_type = 'payment' and e.ledger_account = 'receivable'
       and e.account_id in (${sql.join(filter.accountIds.map((i) => sql`${i}`), sql`, `)})
       and t.effective_on >= ${filter.from}::date
       and not exists (select 1 from billing.ledger_transaction r where r.reverses_transaction_id = t.id)
     group by e.account_id, t.id, t.effective_on
     order by t.effective_on, t.id`);
  return rows.map((r) => ({ accountId: r.account_id, effectiveOn: r.effective_on, amount: BigInt(r.amount) }));
}
