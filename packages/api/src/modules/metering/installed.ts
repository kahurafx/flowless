import type { Transaction } from "@flowless/db";
import { installation, meter } from "@flowless/db/schema/metering";
import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { inIds } from "../../kernel/report-builder";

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
    .where(and(inIds(sql`${installation.servicePointId}`, servicePointIds), isNull(installation.removedAt), eq(meter.kind, "customer")));
  return rows.map((r) => ({ ...r, serial: r.serial.trim().toUpperCase() }));
}

/**
 * Published for NRW (R-01): which of these service points host an installed bulk or master meter. Such a point is a
 * measuring point at a DMA's inlet or outlet, not a customer connection, so it is not a customer of the DMA.
 */
export async function supplyMeterPoints(tx: Transaction, servicePointIds: readonly string[]): Promise<Set<string>> {
  if (!servicePointIds.length) return new Set();
  const rows = await tx
    .select({ servicePointId: installation.servicePointId })
    .from(installation)
    .innerJoin(meter, and(eq(meter.organizationId, installation.organizationId), eq(meter.id, installation.meterId)))
    .where(and(inIds(sql`${installation.servicePointId}`, servicePointIds), isNull(installation.removedAt), inArray(meter.kind, ["bulk", "master"])));
  return new Set(rows.map((r) => r.servicePointId));
}

/** The meter that was installed on a service point at an instant (the newer one at the moment of a change), or null. */
export async function meterOnPointAt(tx: Transaction, servicePointId: string, at: Date): Promise<{ meterId: string; serial: string; kind: string } | null> {
  const [row] = await tx
    .select({ meterId: meter.id, serial: meter.serial, kind: meter.kind })
    .from(installation)
    .innerJoin(meter, and(eq(meter.organizationId, installation.organizationId), eq(meter.id, installation.meterId)))
    .where(and(eq(installation.servicePointId, servicePointId), lte(installation.installedAt, at), or(isNull(installation.removedAt), gte(installation.removedAt, at))))
    .orderBy(desc(installation.installedAt))
    .limit(1);
  return row ?? null;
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
