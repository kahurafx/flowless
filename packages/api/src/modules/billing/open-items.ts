import type { Transaction } from "@flowless/db";
import { sql, type SQL } from "drizzle-orm";
import type { OpenItem } from "./allocation";

/*
 * Per-document open items (P-04, B-17), derived and never stored: an invoice or debit note
 * (not reversed) less the net payment allocations to it less the credit notes that cite it.
 * `asOf` (a date, or null for now and forever) limits everything to what had happened by then.
 */

const horizon = (asOf: string | null) => sql`coalesce(${asOf}::date, 'infinity'::date)`;

/** A derived table of the open documents: one row per document with `open > 0`. */
export function openDocumentsSql(asOf: string | null, accountId?: string): SQL {
  return sql`(
    select d.id as document_id, d.account_id, d.issued_on, d.due_on, d.source, d.created_at,
           (select e.zone_id from billing.ledger_entry e where e.document_id = d.id and e.ledger_account = 'receivable' limit 1) as zone_id,
           (select e.category_id from billing.ledger_entry e where e.document_id = d.id and e.ledger_account = 'receivable' limit 1) as category_id,
           d.total
             - coalesce((select sum(case when a.reverses_allocation_id is null then a.amount else -a.amount end)
                           from billing.payment_allocation a
                           join billing.ledger_transaction t on t.organization_id = a.organization_id and t.id = a.transaction_id
                          where a.document_id = d.id and t.effective_on <= ${horizon(asOf)}), 0)
             + coalesce((select sum(n.total) from billing.document n
                          where n.related_document_id = d.id and n.kind = 'credit_note' and n.issued_on <= ${horizon(asOf)}
                            and not exists (select 1 from billing.document r where r.reverses_document_id = n.id and r.issued_on <= ${horizon(asOf)})), 0) as open
      from billing.document d
     where d.kind in ('invoice', 'debit_note') and d.total > 0 and d.issued_on <= ${horizon(asOf)}
       and not exists (select 1 from billing.document r where r.reverses_document_id = d.id and r.issued_on <= ${horizon(asOf)})
       ${accountId ? sql`and d.account_id = ${accountId}` : sql``}
  ) od`;
}

/** The account's open documents, for allocation (now). */
export async function openDocuments(tx: Transaction, accountId: string): Promise<OpenItem[]> {
  const rows = await tx.execute<{ document_id: string; issued_on: string; open: string }>(
    sql`select od.document_id, od.issued_on::text as issued_on, od.open::text as open from ${openDocumentsSql(null, accountId)} where od.open > 0 order by od.issued_on, od.created_at, od.document_id`,
  );
  return rows.map((r) => ({ documentId: r.document_id, issuedOn: r.issued_on, open: BigInt(r.open) }));
}
