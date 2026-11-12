import type { Transaction } from "@flowless/db";
import { sql } from "drizzle-orm";

/*
 * Billing's published read for Communications' bill campaigns (N-03): the accounts a cycle expected,
 * and for each the invoice its newest outcome produced (billed or billed on an estimate), if any.
 * Read only; nothing here is stored or changes a cycle.
 */
export interface CycleInvoiceFact {
  accountId: string;
  /** The newest outcome (`billed`, `billed_estimate`, `exception`, `excluded` ...), or null while the account has none. */
  outcome: string | null;
  invoice: { id: string; invoiceTypeId: string; number: string; total: bigint; currency: string; issuedOn: string; dueOn: string | null } | null;
}

export async function cycleInvoiceFacts(tx: Transaction, cycleId: string): Promise<{ cycleId: string; period: string; accounts: CycleInvoiceFact[] } | null> {
  const [cycle] = await tx.execute<{ period: string }>(sql`select period from billing.cycle where id = ${cycleId}`);
  if (!cycle) return null;
  const rows = await tx.execute<{ account_id: string; outcome: string | null; id: string | null; invoice_type_id: string | null; number: string | null; total: string | null; currency: string | null; issued_on: string | null; due_on: string | null }>(sql`
    select a.account_id, o.outcome, d.id, d.invoice_type_id, d.number, d.total::text as total, d.currency, d.issued_on::text as issued_on, d.due_on::text as due_on
      from billing.cycle_account a
      left join lateral (
        select x.outcome, x.document_id from billing.cycle_outcome x
         where x.organization_id = a.organization_id and x.cycle_id = a.cycle_id and x.account_id = a.account_id
         order by x.seq desc limit 1) o on true
      left join billing.document d on d.id = o.document_id and d.kind = 'invoice'
     where a.cycle_id = ${cycleId} and a.expected
     order by a.account_id`);
  return {
    cycleId,
    period: cycle.period,
    accounts: rows.map((r) => ({
      accountId: r.account_id,
      outcome: r.outcome,
      invoice: r.id ? { id: r.id, invoiceTypeId: r.invoice_type_id!, number: r.number!, total: BigInt(r.total!), currency: r.currency!, issuedOn: r.issued_on!, dueOn: r.due_on } : null,
    })),
  };
}
