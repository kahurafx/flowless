import { sum } from "./money";
import { periodIndex } from "./period";
import { CONSUMPTION_CODES, type Account, type Doc, type Line, type Policy, type Reading } from "./types";

export function newAccount(o: { status?: string; digits?: number; policy?: Partial<Policy> } = {}): Account {
  return {
    status: o.status ?? "ACTIVE",
    digits: o.digits ?? 4,
    policy: { scaling: "by_period", avgN: 3, fallback: null, ceiling: 300, ...o.policy },
    readings: [],
    docs: [],
    exceptions: [],
    keys: [],
    seq: 0,
  };
}

/** Documents that count: not voided, not a reversal, not a payment. */
export function liveDocs(a: Account): Doc[] {
  return a.docs.filter((d) => !d.voided && d.type !== "reversal" && d.type !== "payment");
}

/** I-2: the balance is always derived from the documents, never stored. */
export function balance(a: Account): bigint {
  return sum(a.docs, (d) => d.total);
}

/** Consumption lines (usage, estimates, true-up, corrections) of live documents for periods lo < p <= hi. */
export function billedConsumption(a: Account, lo: number, hi: number): Line[] {
  return liveDocs(a)
    .filter((d) => periodIndex(d.period) > lo && periodIndex(d.period) <= hi)
    .flatMap((d) => d.lines)
    .filter((l) => CONSUMPTION_CODES.includes(l.code));
}

/**
 * Consumption units on live documents for periods lo < p <= hi, signed: a correction line (CORR) carries its unit delta.
 * Under tier scaling `by_period` the actual line holds the span's whole units and a TRUEUP line credits the estimates in
 * money only, so when the span has a TRUEUP line the estimated units are not counted again. Under scaling `none` the actual
 * line is the remainder and the estimates stand. This is the one definition of "units billed" that the API's NRW read
 * (`billed-units-math.ts`) follows.
 */
export function billedUnits(a: Account, lo: number, hi: number): number {
  const lines = billedConsumption(a, lo, hi);
  const trued = lines.some((l) => l.code === "TRUEUP");
  return lines.reduce((s, l) => (l.code === "TRUEUP" || (trued && l.code === "USAGE_EST") ? s : s + l.units), 0);
}

/** All consumption charged on live documents. */
export function totalConsumption(a: Account): bigint {
  return sum(
    liveDocs(a).flatMap((d) => d.lines).filter((l) => CONSUMPTION_CODES.includes(l.code)),
    (l) => l.amount,
  );
}

/** The latest trusted actual reading before period index `p` (I-5: an estimate is never a baseline). */
export function lastActual(a: Account, p: number): Reading | undefined {
  let best: Reading | undefined;
  for (const r of a.readings) {
    if (r.kind !== "actual" || r.voided || periodIndex(r.period) >= p) continue;
    if (!best || periodIndex(r.period) > periodIndex(best.period)) best = r;
  }
  return best;
}
