import type { DisagreementReason } from "@flowless/shared-types";
import { expectedPerDay, type Neighbour } from "./validate";

/*
 * Customer reading against the meter reader's (M-03, M-11, Phase 9 P4), pure: no I/O, nothing stored. A meter only counts
 * up, so two readings of one meter agree only if the later one is not below the earlier one and the gap is no more than
 * the meter would plausibly have run in the days between them, plus a small tolerance. "Later" is by the instant each was
 * taken (`readAt`), not by who sent it: a customer who looked at the dial on the 5th may honestly show less than the reader
 * on the 20th.
 *   allowed = expectedDailyUse x days x (1 + percent / 100) + units          (days between the two readings)
 *   below   : later < earlier, by more than `units`           -> disagree (lower)
 *   within  : |gap| <= units                                    -> agree (within tolerance)
 *   plausible: 0 <= gap <= allowed                              -> agree
 *   beyond  : gap > allowed                                     -> disagree (excess)
 * With no history to learn the daily use from, a gap over `units` is judged only when the readings were taken less than a
 * day apart; later ones agree, because nothing says what to expect.
 */

const DAY_MS = 86_400_000;

export interface DisagreementConfig {
  /** Absolute margin in units (dial rounding, a different glance at the dial). */
  toleranceUnits: number;
  /** Margin on the expected usage between the two readings, percent. */
  tolerancePercent: number;
  /** How many earlier intervals make the average daily use. */
  historyIntervals: number;
  /** A consumption per day above this many times the average is "high" (the validation setting's factor). */
  highFactor: number;
}

export interface Reading {
  value: number;
  readAt: Date;
}

export interface ComparisonInput {
  staff: Reading;
  customer: Reading;
  /** The last cleared valid actual reading before both (null for a meter's first readings). */
  baseline: Neighbour | null;
  /** Cleared valid actual readings before `baseline`, newest first. */
  history: readonly Neighbour[];
  config: DisagreementConfig;
}

export type Plausibility = "ok" | "high" | "below_baseline" | "unknown";

export interface Comparison {
  agree: boolean;
  /** Why they agree or not. */
  reason: "within_tolerance" | "plausible_usage" | "no_history" | Extract<DisagreementReason, "lower" | "excess">;
  /** Customer value minus staff value (negative: the customer's is lower). */
  difference: number;
  /** Signed days from the staff reading to the customer's (negative: the customer read first). */
  elapsedDays: number;
  /** Mean daily use from valid history, null with no interval to learn from. */
  averageDaily: number | null;
  /** What the meter would plausibly have run between the two, null without history. */
  expectedUsage: number | null;
  /** The largest gap that still agrees (expected usage with margins), null without history. */
  allowedGap: number | null;
  /** Units each reading implies since the baseline, null with no baseline or a reading below it. */
  implied: { staff: number | null; customer: number | null };
  plausibility: { staff: Plausibility; customer: Plausibility };
}

const daysBetween = (from: Date, to: Date) => (to.getTime() - from.getTime()) / DAY_MS;

function plausibilityOf(value: number, at: Date, baseline: Neighbour | null, avg: number | null, highFactor: number): { implied: number | null; plausibility: Plausibility } {
  if (!baseline) return { implied: null, plausibility: "unknown" };
  const implied = value - baseline.value;
  if (implied < 0) return { implied: null, plausibility: "below_baseline" };
  if (avg === null || avg <= 0) return { implied, plausibility: "unknown" };
  const days = Math.max(daysBetween(baseline.readAt, at), 1 / 24);
  return { implied, plausibility: implied / days > avg * highFactor ? "high" : "ok" };
}

export function compareReadings(input: ComparisonInput): Comparison {
  const { staff, customer, baseline, history, config } = input;
  const averageDaily = baseline ? expectedPerDay(baseline, history, config.historyIntervals) : null;
  const elapsedDays = daysBetween(staff.readAt, customer.readAt);
  const customerIsLater = elapsedDays >= 0;
  const early = customerIsLater ? staff : customer;
  const late = customerIsLater ? customer : staff;
  const gap = late.value - early.value;
  const days = Math.abs(elapsedDays);
  const expectedUsage = averageDaily === null ? null : averageDaily * days;
  const allowedGap = expectedUsage === null ? null : expectedUsage * (1 + config.tolerancePercent / 100) + config.toleranceUnits;

  const s = plausibilityOf(staff.value, staff.readAt, baseline, averageDaily, config.highFactor);
  const c = plausibilityOf(customer.value, customer.readAt, baseline, averageDaily, config.highFactor);
  const base = {
    difference: customer.value - staff.value,
    elapsedDays,
    averageDaily,
    expectedUsage,
    allowedGap,
    implied: { staff: s.implied, customer: c.implied },
    plausibility: { staff: s.plausibility, customer: c.plausibility },
  };

  if (gap < 0) return { ...base, agree: -gap <= config.toleranceUnits, reason: -gap <= config.toleranceUnits ? "within_tolerance" : "lower" };
  if (gap <= config.toleranceUnits) return { ...base, agree: true, reason: "within_tolerance" };
  if (allowedGap === null) return days < 1 ? { ...base, agree: false, reason: "excess" } : { ...base, agree: true, reason: "no_history" };
  return gap <= allowedGap ? { ...base, agree: true, reason: "plausible_usage" } : { ...base, agree: false, reason: "excess" };
}
