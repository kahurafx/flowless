import type { Transaction } from "@flowless/db";
import { installation, meter } from "@flowless/db/schema/metering";
import type { MeterDirection } from "@flowless/shared-types";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { readSetting } from "../../kernel/config-store";
import { regionalSetting } from "../../kernel/regional";
import { daysIn, inflowOver, netInflow, type InflowFlag, type InflowReading } from "./inflow-math";
import { readingsFor, type ReadingView } from "./reads";

/*
 * Published reads for NRW (R-01, M-12): what a DMA's bulk meters measured in a window, derived from their actual
 * readings on every call and never stored. Estimates and uncleared readings are never baselines (I-5), so they are not
 * used. Meters are found by their DMA whatever their status, so a meter replaced inside the window still counts for the
 * part of the window it covered (the old meter's `final` and the new one's `initial` reading bound their own series).
 */

export interface BulkMeterInflow {
  meterId: string;
  serial: string;
  kind: "bulk" | "master";
  direction: MeterDirection;
  /** The service point the meter is (or last was) installed on, null when it never was. A replacement shares its predecessor's point. */
  servicePointId: string | null;
  /** The meter is installed now (not removed or replaced). */
  installed: boolean;
  /** Units in the window from the actual readings spanning it, pro-rated per day. */
  volume: number;
  windowDays: number;
  coveredDays: number;
  /** The actual-to-actual span the volume was taken from (reading days), null when none. */
  spanFrom: string | null;
  spanTo: string | null;
  flags: InflowFlag[];
}

export interface BulkInflow {
  dmaId: string;
  from: string;
  to: string;
  meters: BulkMeterInflow[];
  /** Sum of the inlets, of the outlets, and inlets minus outlets. */
  inlet: number;
  outlet: number;
  net: number;
  /** At least one inlet and the readings at every service point cover the whole window (a meter replaced inside the window is covered by its old and new meter together). */
  complete: boolean;
}

const localDay = (at: Date, timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

const toInput = (r: ReadingView, timeZone: string): InflowReading => ({ day: localDay(r.readAt, timeZone), units: r.units, purpose: r.purpose, hasPrevious: r.previousValue !== null });

/** The instants a window of local dates starts and ends at (end exclusive). */
async function windowInstants(tx: Transaction, from: string, to: string, timeZone: string): Promise<{ start: Date; end: Date }> {
  const rows = await tx.execute<{ s: string; e: string }>(sql`select (${from}::date::timestamp at time zone ${timeZone}) as s, ((${to}::date + 1)::timestamp at time zone ${timeZone}) as e`);
  const row = rows[0]!;
  return { start: new Date(row.s), end: new Date(row.e) };
}

/**
 * Published read (R-01): per bulk or master meter of a DMA, the volume between its actual readings spanning the dates
 * `from` to `to` (inclusive, organization time zone), pro-rated per day where the readings do not line up with the window,
 * with the span used, the direction and flags (`no_actual_reading`, `single_reading`, `stale`, `starts_late`,
 * `unconfirmed_drop`). Net inflow is the inlets minus the outlets. Rollover is counted through the reading's confirmed wrap.
 */
export async function bulkInflow(tx: Transaction, f: { dmaId: string; from: string; to: string }): Promise<BulkInflow> {
  const timeZone = (await readSetting(tx, regionalSetting)).value.timeZone;
  const { start, end } = await windowInstants(tx, f.from, f.to, timeZone);
  const meters = await tx
    .select({ id: meter.id, serial: meter.serial, kind: meter.kind, direction: meter.direction })
    .from(meter)
    .where(and(eq(meter.dmaId, f.dmaId), inArray(meter.kind, ["bulk", "master"])))
    .orderBy(asc(meter.serial));
  // Where each meter is installed (or was last): a replacement takes its predecessor's service point.
  const installs = meters.length
    ? await tx
        .select({ meterId: installation.meterId, servicePointId: installation.servicePointId, removedAt: installation.removedAt })
        .from(installation)
        .where(inArray(installation.meterId, meters.map((m) => m.id)))
        .orderBy(desc(installation.installedAt))
    : [];
  const placeOf = new Map<string, { servicePointId: string; installed: boolean }>();
  for (const i of installs) if (!placeOf.has(i.meterId)) placeOf.set(i.meterId, { servicePointId: i.servicePointId, installed: i.removedAt === null });
  const out: BulkMeterInflow[] = [];
  for (const m of meters) {
    const base = { meterId: m.id, validOnly: true, clearedOnly: true, actualOnly: true } as const;
    const [anchor] = await readingsFor(tx, { ...base, to: new Date(start.getTime() - 1), order: "desc", limit: 1 });
    const inside = await readingsFor(tx, { ...base, from: start, to: new Date(end.getTime() - 1), order: "asc", limit: 20_000 });
    const [after] = await readingsFor(tx, { ...base, from: end, order: "asc", limit: 1 });
    const series = [...(anchor ? [anchor] : []), ...inside, ...(after ? [after] : [])];
    const r = inflowOver(series.map((x) => toInput(x, timeZone)), f.from, f.to);
    const place = placeOf.get(m.id);
    out.push({ meterId: m.id, serial: m.serial, kind: m.kind === "master" ? "master" : "bulk", direction: m.direction ?? "inlet", servicePointId: place?.servicePointId ?? null, installed: place?.installed ?? false, volume: r.volume, windowDays: r.windowDays, coveredDays: r.coveredDays, spanFrom: r.spanFrom, spanTo: r.spanTo, flags: r.flags });
  }
  const sum = (d: MeterDirection) => Math.round(out.filter((m) => m.direction === d).reduce((s, m) => s + m.volume, 0) * 1000) / 1000;
  const days = daysIn(f.from, f.to);
  // Coverage is per measuring point: a meter replaced inside the window leaves each of its two meters short on their own.
  const covered = new Map<string, number>();
  for (const m of out) covered.set(m.servicePointId ?? m.meterId, (covered.get(m.servicePointId ?? m.meterId) ?? 0) + m.coveredDays);
  return {
    dmaId: f.dmaId,
    from: f.from,
    to: f.to,
    meters: out,
    inlet: sum("inlet"),
    outlet: sum("outlet"),
    net: netInflow(out),
    complete: out.some((m) => m.direction === "inlet") && [...covered.values()].every((c) => c >= days),
  };
}

export interface DmaWithBulkMeters {
  dmaId: string;
  /** Meters installed now (a meter that was replaced or removed is not counted, so an inlet and its successor are one inlet). */
  inlets: number;
  outlets: number;
  /** Every bulk or master meter registered for the DMA, whatever its status. */
  registeredInlets: number;
  registeredOutlets: number;
}

/** Published read (R-01, M-12): the DMAs that have at least one bulk or master meter, with how many are inlets and outlets (installed now, and registered). */
export async function dmasWithBulkMeters(tx: Transaction): Promise<DmaWithBulkMeters[]> {
  const rows = await tx
    .select({ dmaId: meter.dmaId, direction: meter.direction, installed: sql<boolean>`${installation.id} is not null` })
    .from(meter)
    .leftJoin(installation, and(eq(installation.organizationId, meter.organizationId), eq(installation.meterId, meter.id), isNull(installation.removedAt)))
    .where(and(inArray(meter.kind, ["bulk", "master"]), isNotNull(meter.dmaId)));
  const byDma = new Map<string, DmaWithBulkMeters>();
  for (const r of rows) {
    const d = byDma.get(r.dmaId!) ?? { dmaId: r.dmaId!, inlets: 0, outlets: 0, registeredInlets: 0, registeredOutlets: 0 };
    if (r.direction === "outlet") {
      d.registeredOutlets += 1;
      if (r.installed) d.outlets += 1;
    } else {
      d.registeredInlets += 1;
      if (r.installed) d.inlets += 1;
    }
    byDma.set(r.dmaId!, d);
  }
  return [...byDma.values()].sort((a, b) => a.dmaId.localeCompare(b.dmaId));
}
