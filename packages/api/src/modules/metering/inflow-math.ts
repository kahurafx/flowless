/*
 * Pure arithmetic of a bulk meter's volume over a window (R-01). No I/O: `inflow.ts` gathers the readings.
 *
 * A reading is taken at the end of its (organization-local) day, so the units between two actual readings on days a < b
 * belong to the days a+1 .. b (b - a days; two readings on the same day count as that one day). The window is a run of
 * whole days, from and to inclusive. A span that only partly overlaps the window contributes units x overlap / span days
 * (pro-rated per day). Volume is rounded once, at the end.
 */

export interface InflowReading {
  /** Local calendar day of `read_at` (yyyy-mm-dd). */
  day: string;
  /** Units since the meter's previous cleared actual reading (rollover counted); null for an `initial` reading or an unconfirmed drop. */
  units: number | null;
  purpose: "routine" | "initial" | "final" | "correction" | string;
  /** The previous cleared actual reading exists (so a null `units` on a non-initial reading is a gap, not a baseline). */
  hasPrevious: boolean;
}

export const INFLOW_FLAGS = ["no_actual_reading", "single_reading", "stale", "starts_late", "unconfirmed_drop"] as const;
export type InflowFlag = (typeof INFLOW_FLAGS)[number];

export interface InflowResult {
  /** Units in the window, to 3 decimals. */
  volume: number;
  windowDays: number;
  /** Days of the window inside a span with known units. */
  coveredDays: number;
  /** The actual-to-actual span the volume came from (days of the earliest and latest reading used), null when none. */
  spanFrom: string | null;
  spanTo: string | null;
  flags: InflowFlag[];
}

const DAY = 86_400_000;
export const dayNumber = (d: string) => Math.floor(Date.parse(`${d}T00:00:00Z`) / DAY);
const dayText = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);

/** Days in a window of dates, inclusive. */
export const daysIn = (from: string, to: string) => dayNumber(to) - dayNumber(from) + 1;

/** `readings` are one meter's cleared, valid, actual readings, oldest first, from the last one before the window to the first one after it. */
export function inflowOver(readings: readonly InflowReading[], from: string, to: string): InflowResult {
  const f = dayNumber(from);
  const t = dayNumber(to);
  if (t < f) throw new Error("inflowOver: the window ends before it starts");
  const windowDays = t - f + 1;
  const flags = new Set<InflowFlag>();
  let volume = 0;
  let covered = 0;
  let spanFrom: number | null = null;
  let spanTo: number | null = null;
  if (readings.length === 0) flags.add("no_actual_reading");
  else if (readings.length === 1) flags.add("single_reading");
  for (let i = 1; i < readings.length; i++) {
    const cur = readings[i]!;
    const a = dayNumber(readings[i - 1]!.day);
    const b = dayNumber(cur.day);
    if (cur.units === null) {
      if (cur.purpose !== "initial" && cur.hasPrevious) flags.add("unconfirmed_drop");
      continue;
    }
    const start = a === b ? b : a + 1;
    const len = a === b ? 1 : b - a;
    const overlap = Math.min(b, t) - Math.max(start, f) + 1;
    if (overlap <= 0) continue;
    volume += (cur.units * overlap) / len;
    covered += overlap;
    spanFrom = spanFrom === null ? a : Math.min(spanFrom, a);
    spanTo = spanTo === null ? b : Math.max(spanTo, b);
  }
  if (readings.length > 0) {
    if (dayNumber(readings[readings.length - 1]!.day) < t) flags.add("stale");
    if (dayNumber(readings[0]!.day) >= f) flags.add("starts_late");
  }
  return {
    volume: Math.round(volume * 1000) / 1000,
    windowDays,
    coveredDays: covered,
    spanFrom: spanFrom === null ? null : dayText(spanFrom),
    spanTo: spanTo === null ? null : dayText(spanTo),
    flags: INFLOW_FLAGS.filter((x) => flags.has(x)),
  };
}

export interface MeterInflow {
  kind: "bulk" | "master";
  direction: "inlet" | "outlet";
  volume: number;
  coveredDays: number;
  windowDays: number;
}

/** Net input to a DMA: inlets minus outlets (an outlet exports to a neighbouring DMA), to 3 decimals. */
export function netInflow(meters: readonly Pick<MeterInflow, "direction" | "volume">[]): number {
  let net = 0;
  for (const m of meters) net += m.direction === "inlet" ? m.volume : -m.volume;
  return Math.round(net * 1000) / 1000;
}
