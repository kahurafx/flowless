import type { PaymentChannel } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import type { ProviderReport, ProviderReportContext, ProviderReportSource } from "./provider-report";

/*
 * The provider side of the three-way reconciliation (P-08) for channels whose provider report is
 * an imported bank statement (P6-5). Only COMMITTED batches count. A batch covers its channel
 * for every day from the first to the last date among its valid lines, on the stated assumption
 * that a statement lists every credit in its date range; a channel is therefore compared only on
 * days a committed statement spans, and a payment on any other day stays `unverified` rather than
 * being called missing. Rows are the batch's valid lines (no errors, not skipped) dated that day
 * in the organization's time zone; a reference in two batches counts once.
 */

export const STATEMENT_SOURCE_NAME = "payments.statement_import";

export const statementReportSource: ProviderReportSource = {
  name: STATEMENT_SOURCE_NAME,
  async report({ tx, day, timeZone }: ProviderReportContext): Promise<ProviderReport | null> {
    const dayOf = sql`to_char(r.occurred_at at time zone ${timeZone}, 'YYYY-MM-DD')`;
    const covering = await tx.execute<{ id: string; channel: PaymentChannel }>(sql`
      select b.id, b.channel
        from payments.statement_batch b
        join payments.statement_commit c on c.organization_id = b.organization_id and c.batch_id = b.id
        join payments.statement_row r on r.organization_id = b.organization_id and r.batch_id = b.id
         and r.skip_reason is null and r.errors = '[]'::jsonb and r.occurred_at is not null
       group by b.id, b.channel
      having min(${dayOf}) <= ${day} and max(${dayOf}) >= ${day}`);
    if (covering.length === 0) return null;
    const ids = covering.map((c) => c.id);
    const rows = await tx.execute<{ channel: PaymentChannel; reference: string; amount: string; currency: string }>(sql`
      select distinct on (b.channel, r.reference) b.channel, r.reference, r.amount::text as amount, r.currency
        from payments.statement_row r
        join payments.statement_batch b on b.organization_id = r.organization_id and b.id = r.batch_id
       where r.batch_id in (select value::uuid from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
         and r.skip_reason is null and r.errors = '[]'::jsonb and r.reference is not null and r.amount is not null
         and ${dayOf} = ${day}
       order by b.channel, r.reference, r.row_number`);
    return {
      channels: [...new Set(covering.map((c) => c.channel))],
      rows: rows.map((r) => ({ channel: r.channel, reference: r.reference, amount: BigInt(r.amount), currency: r.currency })),
    };
  },
};
