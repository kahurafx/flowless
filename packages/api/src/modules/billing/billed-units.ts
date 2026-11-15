import type { Transaction } from "@flowless/db";
import { sql } from "drizzle-orm";
import { inIds } from "../../kernel/report-builder";
import { billedUnitsOver, type BilledLine, type BilledUnits } from "./billed-units-math";

/*
 * Published read for NRW (R-01): the consumption units Billing billed, attributed per day over a window of dates. Derived on
 * every call from the live documents' consumption lines, never stored. A line's units are spread over its service span
 * (`service_from` to `service_to`, else the document's period); a line with neither is left out. Invoices and credit notes
 * count (a negative usage bill is posted as a credit note and keeps its units); a document that a reversal voided does not.
 * Estimated lines (USAGE_EST) are told apart from actual ones, and estimated days a later true-up line covers are dropped
 * so the units are not counted twice (see `billed-units-math.ts`). Accounts with no line in the window are left out.
 *
 * Corrections (B-14): a correction note (credit or debit, line code CORR) carries the signed unit delta of the reading it
 * re-prices in `quantity` (negative on a credit note), attributed over the span of the reading it corrects. Those units are
 * added as they are stored: the sign of the units is never taken from the kind of document. A correction that predates this
 * (quantity null) counts as 0, as before. Void and re-bill needs nothing extra: a voided document (and the reversal of a
 * correction note) drops out with its own units and the re-bill brings its own.
 */
export type BilledUnitsByAccount = BilledUnits;

export async function billedUnitsByAccount(tx: Transaction, f: { from: string; to: string; accountIds?: readonly string[] }): Promise<BilledUnitsByAccount[]> {
  if (f.accountIds && f.accountIds.length === 0) return [];
  const only = f.accountIds ? sql`and ${inIds(sql`d.account_id`, f.accountIds)}` : sql``;
  const rows = await tx.execute<{ account_id: string; line_type: string; quantity: string | null; f: string; t: string; est: boolean | null; corr: boolean | null }>(sql`
    select d.account_id, l.line_type, l.quantity::text as quantity,
           coalesce(l.service_from, d.period_from)::text as f, coalesce(l.service_to, d.period_to)::text as t,
           (l.calculation->>'code' = 'USAGE_EST') as est, (l.calculation->>'code' = 'CORR') as corr
      from billing.document d
      join billing.document_line l on l.organization_id = d.organization_id and l.document_id = d.id
     where d.kind in ('invoice', 'credit_note', 'debit_note') and l.line_type in ('consumption', 'true_up')
       and (d.kind <> 'debit_note' or l.calculation->>'code' = 'CORR')
       and not exists (select 1 from billing.document r where r.organization_id = d.organization_id and r.reverses_document_id = d.id)
       and coalesce(l.service_from, d.period_from) <= ${f.to}::date and coalesce(l.service_to, d.period_to) >= ${f.from}::date ${only}`);
  const lines: BilledLine[] = rows.map((r) => ({
    accountId: r.account_id,
    type: r.line_type === "true_up" ? "true_up" : "consumption",
    from: r.f,
    to: r.t,
    quantity: r.quantity === null ? 0 : Number(r.quantity),
    estimated: r.est ?? false,
    ...(r.corr ? { correction: true } : {}),
  }));
  return billedUnitsOver(lines, f.from, f.to);
}
