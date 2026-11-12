import type { Transaction } from "@flowless/db";
import { sql } from "drizzle-orm";
import { inIds } from "../../kernel/report-builder";
import { openDocumentsSql } from "./open-items";

/*
 * Billing's published read for debtor ageing (D-06): for accounts that owe, the open items with their due dates, so the
 * caller can place each amount in a bucket. Derived on every call from documents and the ledger, nothing stored. Paged
 * by account id; account lists go in as ONE bound parameter. The items of an account may add up to more than its balance
 * (unallocated credit leaves old documents open): the caller caps them (oldest cleared first), as `overdueArrears` does.
 */

export interface AgedItem {
  /** Due date, else the issue date; for the part of the balance no document explains, the date of the ledger debit or the import cutover. Null when unknown. */
  dueOn: string | null;
  /** Positive minor units. */
  open: bigint;
  /** From the legacy import (`source = migration`), or the remainder of an account that has imported postings. */
  imported: boolean;
}

export interface AgedAccount {
  accountId: string;
  /** What the account owes in all (positive). */
  balance: bigint;
  items: AgedItem[];
}

export async function agedBalances(tx: Transaction, filter: { accountIds?: readonly string[]; after?: string | null; limit?: number } = {}): Promise<AgedAccount[]> {
  if (filter.accountIds && filter.accountIds.length === 0) return [];
  const only = filter.accountIds ? sql`and ${inIds(sql`b.account_id`, filter.accountIds)}` : sql``;
  const after = filter.after ? sql`and b.account_id > ${filter.after}::uuid` : sql``;
  const limit = filter.limit ? sql`limit ${filter.limit}` : sql``;
  const accounts = await tx.execute<{ account_id: string; balance: string; has_imported: boolean; loose_on: string | null; cutover: string | null }>(sql`
    with bal as (
      select e.account_id, sum(case e.side when 'debit' then e.amount else -e.amount end) as balance
        from billing.ledger_entry e
       where e.ledger_account = 'receivable' and e.account_id is not null
       group by e.account_id
    )
    select b.account_id, b.balance::text as balance,
           exists (select 1 from billing.ledger_entry e join billing.ledger_transaction t on t.organization_id = e.organization_id and t.id = e.transaction_id
                    where e.account_id = b.account_id and e.ledger_account = 'receivable' and t.source = 'migration') as has_imported,
           (select min(t.effective_on)::text from billing.ledger_entry e join billing.ledger_transaction t on t.organization_id = e.organization_id and t.id = e.transaction_id
             where e.account_id = b.account_id and e.ledger_account = 'receivable' and e.side = 'debit' and t.document_id is null
               and t.source <> 'migration' and t.entry_type not in ('payment', 'reversal')) as loose_on,
           (select lb.cutover_date::text from billing.legacy_balance lb
             where lb.account_id = b.account_id and lb.reverses_balance_id is null
               and not exists (select 1 from billing.legacy_balance x where x.reverses_balance_id = lb.id)
             order by lb.created_at desc limit 1) as cutover
      from bal b
     where b.balance > 0 ${only} ${after}
     order by b.account_id
     ${limit}`);
  if (accounts.length === 0) return [];
  const docs = await tx.execute<{ account_id: string; due_on: string; open: string; imported: boolean }>(sql`
    select od.account_id, coalesce(od.due_on, od.issued_on)::text as due_on, od.open::text as open, (od.source = 'migration') as imported
      from ${openDocumentsSql(null)}
     where od.open > 0 and ${inIds(sql`od.account_id`, accounts.map((a) => a.account_id))}
     order by od.account_id, coalesce(od.due_on, od.issued_on), od.created_at, od.document_id`);
  const byAccount = new Map<string, AgedItem[]>();
  for (const d of docs) {
    const list = byAccount.get(d.account_id) ?? [];
    list.push({ dueOn: d.due_on, open: BigInt(d.open), imported: d.imported });
    byAccount.set(d.account_id, list);
  }
  return accounts.map((a) => {
    const items = byAccount.get(a.account_id) ?? [];
    const balance = BigInt(a.balance);
    const remainder = balance - items.reduce((s, i) => s + i.open, 0n);
    // What no document explains: an import's opening balance (dated by its cutover) or a native debit without a document.
    if (remainder > 0n) items.push({ dueOn: a.has_imported ? a.cutover : a.loose_on, open: remainder, imported: a.has_imported });
    return { accountId: a.account_id, balance, items };
  });
}
