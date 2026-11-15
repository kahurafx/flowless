/*
 * Pure arithmetic behind `billedUnitsByAccount` (R-01): billed consumption units attributed per day over a window.
 *
 * A consumption line's quantity is spread evenly over the days of its service span (from and to inclusive). Estimated
 * lines (calculation code USAGE_EST) are told apart from actual ones. When a later actual bill covers an estimated span
 * with a `true_up` line (tier scaling `by_period`: the actual line carries the span's whole units and the true-up line
 * credits the estimates in money only), the estimated units on the days of that true-up span are dropped, or they would
 * be counted twice. Under scaling `none` the actual line carries only the remainder and no true-up line exists, so both
 * stand. A correction line carries a signed delta over its span: it adds to the actual units but does not count as an actual bill
 * covering the days. Units are rounded once per account, at the end.
 */

export interface BilledLine {
  accountId: string;
  type: "consumption" | "true_up";
  /** Service span, inclusive dates (yyyy-mm-dd). */
  from: string;
  to: string;
  /** Units; ignored for a true-up line. */
  quantity: number;
  estimated: boolean;
  /** A correction line (CORR): its quantity is a signed unit delta, added to the actual units but never a bill covering the days. */
  correction?: boolean;
}

export interface BilledUnits {
  accountId: string;
  /** Units attributed to the window, actual plus estimated (3 decimals). */
  units: number;
  actualUnits: number;
  estimatedUnits: number;
  windowDays: number;
  /** Days of the window inside an actual consumption line / an estimated one that was not trued up. */
  actualDays: number;
  estimatedDays: number;
  /** An actual bill covers every day of the window. */
  actualSpansWindow: boolean;
}

const DAY = 86_400_000;
const dayNumber = (d: string) => Math.floor(Date.parse(`${d}T00:00:00Z`) / DAY);
const round3 = (n: number) => Math.round(n * 1000) / 1000;

export function billedUnitsOver(lines: readonly BilledLine[], from: string, to: string): BilledUnits[] {
  const f = dayNumber(from);
  const t = dayNumber(to);
  if (t < f) throw new Error("billedUnitsOver: the window ends before it starts");
  const n = t - f + 1;
  const byAccount = new Map<string, BilledLine[]>();
  for (const l of lines) byAccount.set(l.accountId, [...(byAccount.get(l.accountId) ?? []), l]);
  const out: BilledUnits[] = [];
  for (const [accountId, mine] of byAccount) {
    const trued = new Uint8Array(n);
    for (const l of mine) {
      if (l.type !== "true_up") continue;
      for (let d = Math.max(dayNumber(l.from), f); d <= Math.min(dayNumber(l.to), t); d++) trued[d - f] = 1;
    }
    const actual = new Float64Array(n);
    const estimated = new Float64Array(n);
    const actualCovered = new Uint8Array(n);
    const estimatedCovered = new Uint8Array(n);
    for (const l of mine) {
      if (l.type !== "consumption") continue;
      const a = dayNumber(l.from);
      const b = dayNumber(l.to);
      const rate = l.quantity / (b - a + 1);
      for (let d = Math.max(a, f); d <= Math.min(b, t); d++) {
        const i = d - f;
        if (l.estimated) {
          if (trued[i]) continue;
          estimated[i]! += rate;
          estimatedCovered[i] = 1;
        } else {
          actual[i]! += rate;
          if (!l.correction) actualCovered[i] = 1;
        }
      }
    }
    const sum = (xs: Float64Array) => xs.reduce((s, x) => s + x, 0);
    const count = (xs: Uint8Array) => xs.reduce((s, x) => s + x, 0);
    const actualUnits = sum(actual);
    const estimatedUnits = sum(estimated);
    const actualDays = count(actualCovered);
    out.push({
      accountId,
      units: round3(actualUnits + estimatedUnits),
      actualUnits: round3(actualUnits),
      estimatedUnits: round3(estimatedUnits),
      windowDays: n,
      actualDays,
      estimatedDays: count(estimatedCovered),
      actualSpansWindow: actualDays === n,
    });
  }
  return out.sort((x, y) => x.accountId.localeCompare(y.accountId));
}
