/*
 * The parallel-run comparison rules (Q-10), pure: no I/O, no clock. Money is bigint minor units; percentages are
 * integer basis points (1 bp = 0.01 %), never floats. The difference is always Flowless less legacy.
 */

export interface Tolerance {
  /** An absolute difference up to this many minor units is within tolerance. */
  toleranceMinor: bigint;
  /** A difference up to this many basis points of the legacy figure is within tolerance. */
  toleranceBp: number;
  /** With equal units, a difference up to this many minor units is put down to rounding. */
  roundingMinor: bigint;
}

export const COMPARISON_STATUSES = ["matched", "within_tolerance", "different", "missing_flowless", "missing_legacy"] as const;
export type ComparisonStatus = (typeof COMPARISON_STATUSES)[number];

export const DIFFERENCE_REASONS = ["no_baseline", "estimated", "units_differ", "tariff_difference", "rounding", "not_billed", "account_not_imported", "units_unknown"] as const;
export type DifferenceReason = (typeof DIFFERENCE_REASONS)[number];

export const REASON_LABELS: Readonly<Record<DifferenceReason, string>> = {
  no_baseline: "Flowless holds the account for a missing baseline reading (NO_BASELINE)",
  estimated: "Flowless billed an estimate",
  units_differ: "The units differ (different readings or baseline)",
  tariff_difference: "Same units, different amount: the tariff or its bands differ",
  rounding: "Same units, a difference small enough to be rounding",
  not_billed: "Flowless did not bill the account for the period",
  account_not_imported: "The account was not imported into Flowless",
  units_unknown: "Units are missing on one side, so the cause cannot be told",
};

/** Exact decimal text (up to 6 places) as millionths; null when absent or not a decimal. */
export function unitsToMicro(text: string | null | undefined): bigint | null {
  if (text === null || text === undefined || text === "") return null;
  const m = /^(-?)(\d+)(?:\.(\d{1,6}))?\d*$/.exec(text.trim());
  if (!m) return null;
  const micro = BigInt(m[2]!) * 1_000_000n + BigInt((m[3] ?? "").padEnd(6, "0"));
  return m[1] ? -micro : micro;
}

const abs = (n: bigint) => (n < 0n ? -n : n);

/** |difference| / |legacy| in basis points, rounded half up; null when legacy is zero (undefined ratio). */
export function percentBp(difference: bigint, legacy: bigint): number | null {
  if (legacy === 0n) return null;
  const num = abs(difference) * 10_000n;
  const den = abs(legacy);
  return Number((num * 2n + den) / (den * 2n));
}

export const formatBp = (bp: number | null): string => (bp === null ? "" : `${Math.floor(bp / 100)}.${String(bp % 100).padStart(2, "0")}`);

/** The status of two amounts. */
export function compareAmount(legacy: bigint, flowless: bigint, tol: Tolerance): { status: "matched" | "within_tolerance" | "different"; difference: bigint; bp: number | null } {
  const difference = flowless - legacy;
  if (difference === 0n) return { status: "matched", difference, bp: 0 };
  const bp = percentBp(difference, legacy);
  const within = abs(difference) <= tol.toleranceMinor || (bp !== null && bp <= tol.toleranceBp);
  return { status: within ? "within_tolerance" : "different", difference, bp };
}

export interface LegacyBilling {
  units: string | null;
  billed: bigint | null;
  invoiceCount: number | null;
}
export interface FlowlessBilling {
  units: string | null;
  billed: bigint;
  invoiceCount: number;
  estimated: boolean;
}

export interface BillingComparison {
  status: ComparisonStatus;
  /** Flowless less legacy, minor units; null when one side is missing. */
  difference: bigint | null;
  bp: number | null;
  unitsDifference: bigint | null;
  reason: DifferenceReason | null;
}

/** Last-cycle billing of one account: legacy against Flowless. */
export function compareBilling(input: { legacy: LegacyBilling | null; flowless: FlowlessBilling | null; noBaselineHeld: boolean; imported: boolean; tolerance: Tolerance }): BillingComparison {
  const { legacy, flowless, tolerance } = input;
  const legacyBilled = legacy ? ((legacy.billed ?? 0n) > 0n || (legacy.invoiceCount ?? 0) > 0) : false;
  const none = { difference: null, bp: null, unitsDifference: null } as const;
  if (!flowless) {
    if (!legacy || !legacyBilled) return { status: "matched", difference: 0n, bp: 0, unitsDifference: null, reason: null };
    const reason: DifferenceReason = input.noBaselineHeld ? "no_baseline" : input.imported ? "not_billed" : "account_not_imported";
    return { status: "missing_flowless", ...none, reason };
  }
  if (!legacy) return { status: "missing_legacy", ...none, reason: flowless.estimated ? "estimated" : null };
  const legacyAmount = legacy.billed ?? 0n;
  const cmp = compareAmount(legacyAmount, flowless.billed, tolerance);
  const lu = unitsToMicro(legacy.units);
  const fu = unitsToMicro(flowless.units);
  const unitsDifference = lu !== null && fu !== null ? fu - lu : null;
  let reason: DifferenceReason | null = null;
  if (cmp.status !== "matched") {
    if (flowless.estimated) reason = "estimated";
    else if (unitsDifference === null) reason = "units_unknown";
    else if (unitsDifference !== 0n) reason = "units_differ";
    else reason = abs(cmp.difference) <= tolerance.roundingMinor ? "rounding" : "tariff_difference";
  }
  return { status: cmp.status, difference: cmp.difference, bp: cmp.bp, unitsDifference, reason };
}

/** Closing balance of one account: legacy against Flowless as of the period end. */
export function compareClosing(legacy: bigint | null, flowless: bigint | null, tol: Tolerance): { status: ComparisonStatus; difference: bigint | null; bp: number | null } {
  if (legacy === null && flowless === null) return { status: "matched", difference: 0n, bp: 0 };
  if (legacy === null) return { status: "missing_legacy", difference: null, bp: null };
  if (flowless === null) return { status: "missing_flowless", difference: null, bp: null };
  return compareAmount(legacy, flowless, tol);
}

export interface Counts {
  legacy: number | null;
  flowless: number;
  difference: number | null;
}
export const compareCount = (legacy: number | null, flowless: number): Counts => ({ legacy, flowless, difference: legacy === null ? null : flowless - legacy });
