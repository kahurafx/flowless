import type { Transaction } from "@flowless/db";
import { meter } from "@flowless/db/schema/metering";
import type { MeterDirection } from "@flowless/shared-types";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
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
  /** At least one inlet and every meter's readings cover the whole window. */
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
  const out: BulkMeterInflow[] = [];
  for (const m of meters) {
    const base = { meterId: m.id, validOnly: true, clearedOnly: true, actualOnly: true } as const;
    const [anchor] = await readingsFor(tx, { ...base, to: new Date(start.getTime() - 1), order: "desc", limit: 1 });
    const inside = await readingsFor(tx, { ...base, from: start, to: new Date(end.getTime() - 1), order: "asc", limit: 20_000 });
    const [after] = await readingsFor(tx, { ...base, from: end, order: "asc", limit: 1 });
    const series = [...(anchor ? [anchor] : []), ...inside, ...(after ? [after] : [])];
    const r = inflowOver(series.map((x) => toInput(x, timeZone)), f.from, f.to);
    out.push({ meterId: m.id, serial: m.serial, kind: m.kind === "master" ? "master" : "bulk", direction: m.direction ?? "inlet", volume: r.volume, windowDays: r.windowDays, coveredDays: r.coveredDays, spanFrom: r.spanFrom, spanTo: r.spanTo, flags: r.flags });
  }
  const sum = (d: MeterDirection) => Math.round(out.filter((m) => m.direction === d).reduce((s, m) => s + m.volume, 0) * 1000) / 1000;
  return {
    dmaId: f.dmaId,
    from: f.from,
    to: f.to,
    meters: out,
    inlet: sum("inlet"),
    outlet: sum("outlet"),
    net: netInflow(out),
    complete: out.some((m) => m.direction === "inlet") && out.every((m) => m.coveredDays === daysIn(f.from, f.to)),
  };
}

export interface DmaWithBulkMeters {
  dmaId: string;
  inlets: number;
  outlets: number;
}

/** Published read (R-01, M-12): the DMAs that have at least one bulk or master meter, with how many are inlets and outlets. */
export async function dmasWithBulkMeters(tx: Transaction): Promise<DmaWithBulkMeters[]> {
  const rows = await tx
    .select({ dmaId: meter.dmaId, direction: meter.direction, n: sql<number>`count(*)::int` })
    .from(meter)
    .where(and(inArray(meter.kind, ["bulk", "master"]), isNotNull(meter.dmaId)))
    .groupBy(meter.dmaId, meter.direction);
  const byDma = new Map<string, DmaWithBulkMeters>();
  for (const r of rows) {
    const d = byDma.get(r.dmaId!) ?? { dmaId: r.dmaId!, inlets: 0, outlets: 0 };
    if (r.direction === "outlet") d.outlets += r.n;
    else d.inlets += r.n;
    byDma.set(r.dmaId!, d);
  }
  return [...byDma.values()].sort((a, b) => a.dmaId.localeCompare(b.dmaId));
}
