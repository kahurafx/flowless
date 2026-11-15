import type { Transaction } from "@flowless/db";
import type { SerialStatus } from "@flowless/shared-types";
import { sql } from "drizzle-orm";

/*
 * What Inventory's custody trail says about service points (opaque ids, `serial_event.reference`), for the
 * `meter_installed` gate and the nightly check (I-03). Computed from the newest event of each unit.
 */

const idList = (ids: readonly string[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `);

/** Units whose newest event is an installation at one of these service points. */
export async function installedAtServicePoints(tx: Transaction, servicePointIds: readonly string[]): Promise<{ servicePointId: string; serial: string }[]> {
  if (!servicePointIds.length) return [];
  const rows = await tx.execute<{ reference: string; serial: string }>(sql`
    select e.reference, u.serial from inventory.serial_unit u
      join lateral (select x.to_status, x.reference from inventory.serial_event x where x.serial_unit_id = u.id order by x.seq desc limit 1) e on true
     where e.to_status = 'installed' and e.reference in (${idList(servicePointIds)})`);
  return rows.map((r) => ({ servicePointId: r.reference, serial: r.serial }));
}

/** Which of these service points have ever had a unit installed (the trail has an install event for them). */
export async function everInstalledAt(tx: Transaction, servicePointIds: readonly string[]): Promise<Set<string>> {
  if (!servicePointIds.length) return new Set();
  const rows = await tx.execute<{ reference: string }>(sql`select distinct reference from inventory.serial_event where kind = 'install' and reference in (${idList(servicePointIds)})`);
  return new Set(rows.map((r) => r.reference));
}

/** The current status of these serials (upper-case); serials Inventory does not hold are absent. */
export async function statusOfSerials(tx: Transaction, serials: readonly string[]): Promise<Map<string, { status: SerialStatus; reference: string | null }>> {
  const out = new Map<string, { status: SerialStatus; reference: string | null }>();
  if (!serials.length) return out;
  const rows = await tx.execute<{ serial: string; status: SerialStatus; reference: string | null }>(sql`
    select u.serial, e.to_status as status, e.reference from inventory.serial_unit u
      join lateral (select x.to_status, x.reference from inventory.serial_event x where x.serial_unit_id = u.id order by x.seq desc limit 1) e on true
     where u.serial in (${idList(serials)})`);
  for (const r of rows) out.set(r.serial, { status: r.status, reference: r.reference });
  return out;
}

export interface MeterRemovalFact {
  servicePointId: string;
  serial: string;
  removedAt: Date;
  /** The unit status now (`removed` until it is returned or retired). */
  status: SerialStatus;
}

/**
 * Meters taken off these service points since `since` (the custody trail remove events, newest per service
 * point), with where each unit stands now. For Collections month-open review of disconnections (B-12).
 */
export async function removedAtServicePoints(tx: Transaction, servicePointIds: readonly string[], since: Date): Promise<MeterRemovalFact[]> {
  if (!servicePointIds.length) return [];
  const rows = await tx.execute<{ reference: string; serial: string; removed_at: Date | string; status: SerialStatus }>(sql`
    select distinct on (x.reference) x.reference, u.serial, x.created_at as removed_at,
           (select e.to_status from inventory.serial_event e where e.serial_unit_id = u.id order by e.seq desc limit 1) as status
      from inventory.serial_event x join inventory.serial_unit u on u.id = x.serial_unit_id
     where x.kind = 'remove' and x.created_at >= ${since.toISOString()}::timestamptz and x.reference in (${idList(servicePointIds)})
     order by x.reference, x.seq desc`);
  return rows.map((r) => ({ servicePointId: r.reference, serial: r.serial, removedAt: r.removed_at instanceof Date ? r.removed_at : new Date(r.removed_at), status: r.status }));
}
