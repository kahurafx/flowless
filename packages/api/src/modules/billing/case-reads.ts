import type { Transaction } from "@flowless/db";
import { sql } from "drizzle-orm";
import { inIds } from "../../kernel/report-builder";

/*
 * Published read for NRW (R-02): the revenue-protection cases opened in a window, for the apparent-loss component "unauthorised
 * consumption". Derived from the case log on every call. A case counts when it was OPENED in the window (organization time zone), is
 * of an unauthorised-use kind (`illegal_consumption`, `terminated_but_consuming`), and was not resolved as `false_positive` or
 * `no_action` (nothing was found). Its volume is an explicit `assessedUnits` the office put in the `data` of the opening or an
 * evidence event (the newest wins); a case without one has `assessedUnits: null`. `data.movedBy` of a reconnection case is NOT a
 * volume: the next reading's span bills those units, so counting them as a loss would count them twice.
 */
export const NRW_CASE_KINDS = ["illegal_consumption", "terminated_but_consuming"] as const;

export interface RevenueCaseFact {
  caseId: string;
  kind: string;
  accountId: string;
  servicePointId: string | null;
  openedAt: Date;
  status: "open" | "resolved";
  decision: string | null;
  /** The assessed volume in units, or null when no event carries one. */
  assessedUnits: number | null;
}

export async function revenueCasesInWindow(tx: Transaction, f: { from: string; to: string; timeZone: string; accountIds: readonly string[] }): Promise<RevenueCaseFact[]> {
  if (f.accountIds.length === 0) return [];
  const kinds = sql.join(NRW_CASE_KINDS.map((k) => sql`${k}`), sql`, `);
  const rows = await tx.execute<{ case_id: string; kind: string; account_id: string; service_point_id: string | null; opened_at: Date; decision: string | null; assessed: string | null }>(sql`
    select o.id as case_id, o.kind, o.account_id, o.service_point_id, o.created_at as opened_at, r.decision,
           (select e.data->>'assessedUnits' from billing.revenue_case e
             where e.organization_id = o.organization_id and e.case_id = o.id and e.data ? 'assessedUnits'
               and jsonb_typeof(e.data->'assessedUnits') in ('number', 'string')
             order by e.seq desc limit 1) as assessed
      from billing.revenue_case o
      left join billing.revenue_case r on r.organization_id = o.organization_id and r.case_id = o.id and r.event = 'resolved'
     where o.event = 'opened' and o.kind in (${kinds}) and ${inIds(sql`o.account_id`, f.accountIds)}
       and (o.created_at at time zone ${f.timeZone})::date between ${f.from}::date and ${f.to}::date
       and coalesce(r.decision, '') not in ('false_positive', 'no_action')
     order by o.id`);
  return rows.map((r) => {
    const n = r.assessed === null ? Number.NaN : Number(r.assessed);
    return {
      caseId: r.case_id,
      kind: r.kind,
      accountId: r.account_id,
      servicePointId: r.service_point_id,
      openedAt: new Date(r.opened_at),
      status: r.decision === null ? ("open" as const) : ("resolved" as const),
      decision: r.decision,
      assessedUnits: Number.isFinite(n) && n >= 0 ? n : null,
    };
  });
}
