import type { Transaction } from "@flowless/db";
import { installation, meter } from "@flowless/db/schema/metering";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

/*
 * Published for Inventory's nightly consistency check and its `meter_installed` gate (I-03, C-06): which
 * customer meters Metering says are installed, by serial, so Inventory can compare them with its custody trail
 * without reading the `metering` schema. Serials are returned trimmed and upper-case, as Inventory holds them.
 */

export interface InstalledMeter {
  servicePointId: string;
  meterId: string;
  serial: string;
}

/** The customer meters installed (not removed) at these service points. */
export async function installedMeters(tx: Transaction, servicePointIds: readonly string[]): Promise<InstalledMeter[]> {
  if (!servicePointIds.length) return [];
  const rows = await tx
    .select({ servicePointId: installation.servicePointId, meterId: meter.id, serial: meter.serial })
    .from(installation)
    .innerJoin(meter, and(eq(meter.organizationId, installation.organizationId), eq(meter.id, installation.meterId)))
    .where(and(inArray(installation.servicePointId, [...servicePointIds]), isNull(installation.removedAt), eq(meter.kind, "customer")));
  return rows.map((r) => ({ ...r, serial: r.serial.trim().toUpperCase() }));
}

/** The register's meter for a serial (any case), or null. */
export async function meterBySerial(tx: Transaction, serial: string): Promise<{ meterId: string; serial: string; status: string } | null> {
  const [row] = await tx
    .select({ meterId: meter.id, serial: meter.serial, status: meter.status })
    .from(meter)
    .where(sql`upper(btrim(${meter.serial})) = ${serial.trim().toUpperCase()}`)
    .limit(1);
  return row ?? null;
}
