import type { Transaction } from "@flowless/db";
import { sql } from "drizzle-orm";

/*
 * Billing's published reads for Migration's parallel-run report and replay verification (Q-10, NF-61). Read only,
 * derived on every call, scoped by the caller's transaction. Nothing here is stored.
 */

const idList = (ids: readonly string[]) => sql.join(ids.map((i) => sql`${i}`), sql`, `);

export interface PeriodBillingFact {
  accountId: string;
  /** Invoices in force (not voided) whose service period ends within the window (issue date when there is none). */
  invoiceCount: number;
  /** Their total, minor units. */
  billed: bigint;
  /** Sum of the consumption lines' quantity, as text; null when no invoice has a consumption line. */
  units: string | null;
  /** Any consumption line was priced on an estimate (calculation code USAGE_EST). */
  estimated: boolean;
  /** Payments (ledger `payment` postings, not reversed) with an effective date in the window. */
  paymentCount: number;
}

/** Per account, what Flowless billed and received in a window of dates (inclusive). Accounts with neither are left out. */
export async function periodBillingFacts(tx: Transaction, filter: { from: string; to: string; accountIds?: readonly string[] }): Promise<PeriodBillingFact[]> {
  if (filter.accountIds && filter.accountIds.length === 0) return [];
  const onlyDoc = filter.accountIds ? sql`and d.account_id in (${idList(filter.accountIds)})` : sql``;
  const onlyEntry = filter.accountIds ? sql`and e.account_id in (${idList(filter.accountIds)})` : sql``;
  const invoices = await tx.execute<{ account_id: string; n: number; billed: string; units: string | null; est: boolean | null }>(sql`
    with inv as (
      select d.id, d.organization_id, d.account_id, d.total from billing.document d
       where d.kind = 'invoice' and coalesce(d.period_to, d.issued_on) between ${filter.from}::date and ${filter.to}::date
         and not exists (select 1 from billing.document r where r.reverses_document_id = d.id) ${onlyDoc})
    select i.account_id, count(*)::int as n, sum(i.total)::text as billed, sum(u.units)::text as units, bool_or(coalesce(u.est, false)) as est
      from inv i
      left join lateral (select sum(l.quantity) as units, bool_or(l.calculation->>'code' = 'USAGE_EST') as est
                           from billing.document_line l
                          where l.organization_id = i.organization_id and l.document_id = i.id and l.line_type = 'consumption') u on true
     group by i.account_id`);
  const payments = await tx.execute<{ account_id: string; n: number }>(sql`
    select e.account_id, count(distinct t.id)::int as n
      from billing.ledger_entry e
      join billing.ledger_transaction t on t.organization_id = e.organization_id and t.id = e.transaction_id
     where t.entry_type = 'payment' and e.ledger_account = 'receivable'
       and t.effective_on between ${filter.from}::date and ${filter.to}::date
       and not exists (select 1 from billing.ledger_transaction r where r.reverses_transaction_id = t.id) ${onlyEntry}
     group by e.account_id`);
  const out = new Map<string, PeriodBillingFact>();
  for (const r of invoices) out.set(r.account_id, { accountId: r.account_id, invoiceCount: r.n, billed: BigInt(r.billed), units: r.units, estimated: r.est ?? false, paymentCount: 0 });
  for (const p of payments) {
    const f = out.get(p.account_id) ?? { accountId: p.account_id, invoiceCount: 0, billed: 0n, units: null, estimated: false, paymentCount: 0 };
    f.paymentCount = p.n;
    out.set(p.account_id, f);
  }
  return [...out.values()].sort((a, b) => a.accountId.localeCompare(b.accountId));
}

export interface ImportedInvoiceLine {
  position: number;
  lineType: string;
  description: string;
  quantity: string | null;
  amount: bigint;
  tariffVersionId: string | null;
  chargeItemId: string | null;
  serviceFrom: string | null;
  serviceTo: string | null;
}

export interface ImportedInvoice {
  documentId: string;
  number: string;
  accountId: string;
  legacyInvoiceId: string | null;
  issuedOn: string;
  periodFrom: string | null;
  periodTo: string | null;
  total: bigint;
  lines: ImportedInvoiceLine[];
}

/** Invoices an import wrote (document source `migration`) and still in force, with their lines, for replay verification (NF-61). */
export async function importedInvoices(tx: Transaction, filter: { accountIds?: readonly string[] } = {}): Promise<ImportedInvoice[]> {
  if (filter.accountIds && filter.accountIds.length === 0) return [];
  const only = filter.accountIds ? sql`and d.account_id in (${idList(filter.accountIds)})` : sql``;
  const docs = await tx.execute<{ id: string; number: string; account_id: string; issued_on: string; period_from: string | null; period_to: string | null; total: string }>(sql`
    select d.id, d.number, d.account_id, d.issued_on::text as issued_on, d.period_from::text as period_from, d.period_to::text as period_to, d.total::text as total
      from billing.document d
     where d.kind = 'invoice' and d.source = 'migration'
       and not exists (select 1 from billing.document r where r.reverses_document_id = d.id) ${only}
     order by d.issued_on, d.number`);
  if (docs.length === 0) return [];
  const lines = await tx.execute<{ document_id: string; position: number; line_type: string; description: string; quantity: string | null; amount: string; tariff_version_id: string | null; charge_item_id: string | null; service_from: string | null; service_to: string | null; legacy_invoice: string | null }>(sql`
    select l.document_id, l.position, l.line_type, l.description, l.quantity::text as quantity, l.amount::text as amount, l.tariff_version_id, l.charge_item_id,
           l.service_from::text as service_from, l.service_to::text as service_to, l.calculation->'legacy'->>'invoice' as legacy_invoice
      from billing.document_line l
     where l.document_id in (${idList(docs.map((d) => d.id))})
     order by l.document_id, l.position`);
  return docs.map((d) => {
    const mine = lines.filter((l) => l.document_id === d.id);
    return {
      documentId: d.id,
      number: d.number,
      accountId: d.account_id,
      legacyInvoiceId: mine.find((l) => l.legacy_invoice)?.legacy_invoice ?? null,
      issuedOn: d.issued_on,
      periodFrom: d.period_from,
      periodTo: d.period_to,
      total: BigInt(d.total),
      lines: mine.map((l) => ({ position: l.position, lineType: l.line_type, description: l.description, quantity: l.quantity, amount: BigInt(l.amount), tariffVersionId: l.tariff_version_id, chargeItemId: l.charge_item_id, serviceFrom: l.service_from, serviceTo: l.service_to })),
    };
  });
}
