import type { Transaction } from "@flowless/db";
import { sql } from "drizzle-orm";
import { inIds } from "../../kernel/report-builder";

/*
 * Published read for NRW (R-02): jobs of given kinds, as context for the loss components. Derived on each call.
 * `placedOn` selects by the job's own `area_id` (a DMA is a kernel area; a job without an area is not found by it, and a job placed
 * on a street or a zone above the DMA is not either), `assetIds` by its primary asset (a service point for the inspection kinds).
 * `finding` is `data.finding` of the newest capture, when the kind records one (the illegal-connection inspection).
 * Dates are the job's creation, or completion for `completedOnly`, in the organization's time zone.
 */
export interface JobFact {
  id: string;
  kind: string;
  status: string;
  areaId: string | null;
  assetId: string | null;
  createdAt: Date;
  completedAt: Date | null;
  finding: string | null;
}

export async function jobsOfKinds(
  tx: Transaction,
  f: { kinds: readonly string[]; from: string; to: string; timeZone: string; placedOn?: readonly string[]; assetIds?: readonly string[]; completedOnly?: boolean },
): Promise<JobFact[]> {
  if (f.kinds.length === 0) return [];
  if ((f.placedOn && f.placedOn.length === 0) || (f.assetIds && f.assetIds.length === 0)) return [];
  const kinds = sql.join(f.kinds.map((k) => sql`${k}`), sql`, `);
  const day = f.completedOnly ? sql`w.completed_at` : sql`w.created_at`;
  const rows = await tx.execute<{ id: string; kind: string; status: string; area_id: string | null; asset_id: string | null; created_at: Date; completed_at: Date | null; finding: string | null }>(sql`
    select w.id, w.kind, w.status, w.area_id, w.asset_id, w.created_at, w.completed_at,
           (select c.data->>'finding' from work_orders.work_order_capture c
             where c.organization_id = w.organization_id and c.work_order_id = w.id
             order by c.captured_at desc limit 1) as finding
      from work_orders.work_order w
     where w.kind in (${kinds}) and w.status <> 'cancelled'
       ${f.completedOnly ? sql`and w.status = 'completed'` : sql``}
       ${f.placedOn ? sql`and ${inIds(sql`w.area_id`, f.placedOn)}` : sql``}
       ${f.assetIds ? sql`and ${inIds(sql`w.asset_id`, f.assetIds)}` : sql``}
       and (${day} at time zone ${f.timeZone})::date between ${f.from}::date and ${f.to}::date
     order by w.id`);
  return rows.map((r) => ({ id: r.id, kind: r.kind, status: r.status, areaId: r.area_id, assetId: r.asset_id, createdAt: new Date(r.created_at), completedAt: r.completed_at ? new Date(r.completed_at) : null, finding: r.finding }));
}

/**
 * Published for schedulers (M-12): is a new job for this asset not needed? True when the job `jobId` already exists (in
 * any state), when a job of this kind on the asset is still open, or when one was finished `done` on or after the date
 * `doneSince` (organization time zone; the submission's date for a reviewed job), so the work has been done and its
 * result may still be on the way.
 */
export async function jobCovers(tx: Transaction, f: { kind: string; assetId: string; jobId: string; doneSince: string; timeZone: string }): Promise<boolean> {
  const rows = await tx.execute(sql`
    select 1 from work_orders.work_order w
     where w.id = ${f.jobId}
        or (w.kind = ${f.kind} and w.asset_id = ${f.assetId}
            and (w.status not in ('completed', 'cancelled')
                 or (w.status = 'completed' and coalesce(w.outcome, 'done') = 'done'
                     and (coalesce(w.submitted_at, w.completed_at) at time zone ${f.timeZone})::date >= ${f.doneSince}::date)))
     limit 1`);
  return rows.length > 0;
}
