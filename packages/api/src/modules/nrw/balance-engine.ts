import { nrwMissingInputs, type NrwBalanceFlag, type NrwBalanceStatus } from "@flowless/shared-types";

/*
 * The DMA water balance (R-01), pure: no I/O, no clock. `balance.ts` gathers the three published reads (Metering's bulk inflow,
 * Accounts' DMA membership, Billing's billed units) and the settings; this file turns them into the balance.
 *
 *   net input            = inlets - outlets                    (bulk and master meters, actual-to-actual, pro-rated per day)
 *   authorised consumption = billed actual + billed estimated + assumed
 *   NRW volume           = net input - authorised consumption  (the real-loss remainder; never clamped)
 *
 * Volumes are integer THOUSANDTHS of a unit ("milli") end to end, so sums are exact; the only rounding is where a read gives a
 * fraction (assumed consumption, an account's share) and it is done once per account. Ratios (percent, coverage) are scaled
 * integers (four decimals), rounded half away from zero with BigInt, so no float touches a volume.
 */

/**
 * 3: coverage counts accounts with an actual bill spanning the window AND accounts with an assumed-consumption figure; the actual-only
 * share is kept as `actualShare`, and `assumption_heavy` is flagged when assumed consumption is more than `assumptionHeavyShare` of the
 * billed authorised volume (of the accounts, when nothing is authorised). Runs of engine 1 and 2 measured coverage as the actual-only share.
 * 4: a figure whose input is missing (`nrwMissingInputs`) is null, not 0.
 */
export const ENGINE_VERSION = 4;

export const toMilli = (units: number) => Math.round(units * 1000);

/** A milli volume as a decimal string with three places ("-12.500"). */
export function formatMilli(m: number): string {
  const sign = m < 0 ? "-" : "";
  const abs = Math.abs(m);
  return `${sign}${Math.floor(abs / 1000)}.${String(abs % 1000).padStart(3, "0")}`;
}

/** A four-decimal scaled integer (ratio x 10^4) as a decimal string ("12.3456"). */
export function formatScaled4(v: number): string {
  const sign = v < 0 ? "-" : "";
  const abs = Math.abs(v);
  return `${sign}${Math.floor(abs / 10_000)}.${String(abs % 10_000).padStart(4, "0")}`;
}

/** round(num x scale / den), half away from zero, exactly. */
export function scaledRatio(num: number, den: number, scale: number): number {
  if (den === 0) throw new Error("scaledRatio: division by zero");
  const n = BigInt(num) * BigInt(scale);
  const d = BigInt(den);
  const neg = (n < 0n) !== (d < 0n);
  const an = n < 0n ? -n : n;
  const ad = d < 0n ? -d : d;
  const q = (2n * an + ad) / (2n * ad);
  return Number(neg ? -q : q);
}

const DAY = 86_400_000;
const dayNumber = (d: string) => Math.floor(Date.parse(`${d}T00:00:00Z`) / DAY);
export const daysInWindow = (from: string, to: string) => dayNumber(to) - dayNumber(from) + 1;
const daysInMonthOf = (dayNo: number) => {
  const d = new Date(dayNo * DAY);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
};

/**
 * Units a month assumed, spread over the days of the window, each day taking 1/(days in its month) of the month's units. Splitting
 * a window at any day and adding the parts gives the whole (before the one rounding), so it is additive. Result in milli.
 */
export function assumedMilli(unitsPerMonth: number, from: string, to: string): number {
  let total = 0;
  for (let d = dayNumber(from); d <= dayNumber(to); d++) total += (unitsPerMonth * 1000) / daysInMonthOf(d);
  return Math.round(total);
}

/** The unrounded sum, for the additivity property. */
export function assumedMilliExact(unitsPerMonth: number, from: string, to: string): number {
  let total = 0;
  for (let d = dayNumber(from); d <= dayNumber(to); d++) total += (unitsPerMonth * 1000) / daysInMonthOf(d);
  return total;
}

export interface EngineBulkMeter {
  meterId: string;
  direction: "inlet" | "outlet";
  /** Units in the window from the actual readings (three decimals). */
  volume: number;
  coveredDays: number;
  /** Where it is (or was last) installed; null when it never was (a spare in the register). */
  servicePointId: string | null;
  installed: boolean;
  flags: readonly string[];
}

export interface EngineBilled {
  actualUnits: number;
  estimatedUnits: number;
  /** An actual bill covers every day of the window. */
  actualSpansWindow: boolean;
  actualDays: number;
  estimatedDays: number;
}

export interface EngineAccount {
  accountId: string;
  /** The tariff category code (lower case), null when the account has none or Tariffs cannot name it. */
  categoryCode: string | null;
  /** Some installed customer meter is on one of the account's points in this DMA. */
  metered: boolean;
  /** This account's points in this DMA and in all DMAs (supply points left out): a split account counts its share here. */
  pointsInDma: number;
  pointsTotal: number;
  billed: EngineBilled | null;
}

export interface EngineInput {
  window: { from: string; to: string };
  /** Every bulk or master meter registered for the DMA, whatever its status. */
  bulkMeters: readonly EngineBulkMeter[];
  billingLicensed: boolean;
  /** Customer accounts of the DMA that bill consumption (supply points and accounts that bill none are already left out). */
  accounts: readonly EngineAccount[];
  /** Units a month by category code (lower case). */
  assumedPerMonth: Readonly<Record<string, number>>;
  /** Codes of `assumedPerMonth` that are not a tariff category (the organization typed or renamed one). */
  unknownAssumedCodes: readonly string[];
  /** The least coverage (accounts with an actual bill spanning the window or an assumed figure, over all) the balance is trusted at. */
  minimumShare: number;
  /** Assumed consumption above this share of the billed authorised volume flags `assumption_heavy`. */
  assumptionHeavyShare: number;
}

export interface CategoryAssumed {
  code: string;
  accounts: number;
  unitsPerMonth: number;
  /** Total assumed for these accounts in the window, milli. */
  milli: number;
}

export interface BalanceFigures {
  /** The seven volumes are null when their input is missing (`nrwMissingInputs`): never a 0 in its place. */
  systemInputInlet: number | null;
  systemInputOutlet: number | null;
  netInput: number | null;
  billedMeteredActual: number | null;
  billedEstimated: number | null;
  billedAssumed: number | null;
  billedAuthorisedTotal: number | null;
  /** Null when the balance is `incomplete`. */
  nrwVolume: number | null;
  /** Percent of net input x 10^4, null when not computable. */
  nrwPercentScaled: number | null;
  /** Accounts with an actual bill spanning the window or an assumed figure, over all accounts, x 10^4; null with no accounts or no Billing. */
  coverageScaled: number | null;
  /** Accounts with an actual bill spanning the window, over all accounts, x 10^4; null with no accounts or no Billing. */
  actualShareScaled: number | null;
  accountsTotal: number;
  accountsWithActualSpan: number;
  accountsAssumed: number;
  status: NrwBalanceStatus;
  flags: NrwBalanceFlag[];
  assumedByCategory: CategoryAssumed[];
}

/** Whether the bulk meters measured the whole window: every measuring point (a replaced meter and its successor share one) covers every day, and one is an inlet. */
export function bulkCoverage(meters: readonly EngineBulkMeter[], windowDays: number): { complete: boolean; hasInlet: boolean; points: number } {
  const points = new Map<string, { covered: number; direction: "inlet" | "outlet" }>();
  for (const m of meters) {
    if (m.servicePointId === null) continue; // never installed: a spare, it measures nothing
    const p = points.get(m.servicePointId) ?? { covered: 0, direction: m.direction };
    p.covered += m.coveredDays;
    points.set(m.servicePointId, p);
  }
  const all = [...points.values()];
  return { complete: all.length > 0 && all.every((p) => p.covered >= windowDays), hasInlet: all.some((p) => p.direction === "inlet"), points: all.length };
}

export function computeBalance(input: EngineInput): BalanceFigures {
  const { from, to } = input.window;
  const windowDays = daysInWindow(from, to);
  if (windowDays < 1) throw new Error("computeBalance: the window ends before it starts");
  const flags = new Set<NrwBalanceFlag>();

  // System input: only meters that were installed measured anything; a spare contributes 0 and is not an error.
  let inlet = 0;
  let outlet = 0;
  for (const m of input.bulkMeters) {
    const v = toMilli(m.volume);
    if (m.direction === "outlet") outlet += v;
    else inlet += v;
    // A replaced meter's own `stale` / `no reading` is expected (the successor covers the rest); only the ones in service count.
    if (m.servicePointId !== null && m.installed) {
      if (m.flags.includes("stale")) flags.add("bulk_stale");
      if (m.flags.includes("no_actual_reading")) flags.add("bulk_no_actual_reading");
    }
    if (m.servicePointId !== null && m.flags.includes("unconfirmed_drop")) flags.add("unconfirmed_drop");
  }
  const net = inlet - outlet;
  const cover = bulkCoverage(input.bulkMeters, windowDays);
  if (cover.points === 0) flags.add("no_bulk_meter");
  else if (!cover.hasInlet) flags.add("no_inlet");
  else if (!cover.complete) flags.add("bulk_incomplete");

  // Billed and assumed, per account, rounded once each.
  let actual = 0;
  let estimated = 0;
  let assumed = 0;
  let withSpan = 0;
  let assumedAccounts = 0;
  const byCategory = new Map<string, CategoryAssumed>();
  const unassumedCategories = new Set<string>();
  for (const a of input.accounts) {
    if (a.pointsTotal > a.pointsInDma) flags.add("multi_dma_account");
    const share = a.pointsTotal > 0 ? a.pointsInDma / a.pointsTotal : 1;
    const b = a.billed;
    const hasUnits = b !== null && (b.actualDays > 0 || b.estimatedDays > 0);
    if (b && hasUnits) {
      actual += Math.round(toMilli(b.actualUnits) * share);
      estimated += Math.round(toMilli(b.estimatedUnits) * share);
      if (b.actualSpansWindow) withSpan += 1;
    } else if (!a.metered) {
      // No consumption billed and no meter: a flat-rate or unmetered account. Assume its category's consumption, or leave it unmeasured.
      const code = a.categoryCode;
      const perMonth = code !== null ? input.assumedPerMonth[code] : undefined;
      if (code !== null && perMonth !== undefined) {
        const m = Math.round(assumedMilli(perMonth, from, to) * share);
        assumed += m;
        assumedAccounts += 1;
        const c = byCategory.get(code) ?? { code, accounts: 0, unitsPerMonth: perMonth, milli: 0 };
        c.accounts += 1;
        c.milli += m;
        byCategory.set(code, c);
      } else {
        unassumedCategories.add(code ?? "");
      }
    }
    else flags.add("metered_account_unbilled"); // metered, nothing billed in the window: neither billed nor assumed, it shows as missing coverage
  }
  if (unassumedCategories.size) flags.add("category_without_assumption");
  if (input.unknownAssumedCodes.length) flags.add("unknown_assumed_category");
  if (estimated > 0) flags.add("estimated_billing");
  if (assumed > 0) flags.add("assumed_consumption");
  if (!input.billingLicensed) flags.add("billing_unlicensed");

  const total = input.accounts.length;
  if (total === 0) flags.add("no_accounts");
  // Coverage (owner decision): an account is covered by an actual bill spanning the window or by an assumed figure. An estimated-only,
  // partly billed, unbilled metered or uncategorised account is not, and still lowers it.
  const coverageScaled = total > 0 ? scaledRatio(withSpan + assumedAccounts, total, 10_000) : null;
  const actualShareScaled = total > 0 ? scaledRatio(withSpan, total, 10_000) : null;
  const authorised = actual + estimated + assumed;
  // Strictly more than the threshold, in integers: the assumed share of the authorised volume, or of the accounts when nothing is authorised.
  const heavy = authorised > 0 ? scaledRatio(assumed, authorised, 10_000) : total > 0 ? scaledRatio(assumedAccounts, total, 10_000) : 0;
  if (assumedAccounts > 0 && heavy > Math.round(input.assumptionHeavyShare * 10_000)) flags.add("assumption_heavy");

  const missing = nrwMissingInputs([...flags]);
  const unless = (gone: boolean, v: number) => (gone ? null : v);
  const base = {
    systemInputInlet: unless(missing.systemInput, inlet),
    systemInputOutlet: unless(missing.systemInput, outlet),
    netInput: unless(missing.systemInput, net),
    billedMeteredActual: unless(missing.billed, actual),
    billedEstimated: unless(missing.billed, estimated),
    billedAssumed: unless(missing.assumed, assumed),
    billedAuthorisedTotal: unless(missing.billed, authorised),
    // Without Billing no actual bill can be seen, so neither share is known.
    coverageScaled: input.billingLicensed ? coverageScaled : null,
    actualShareScaled: input.billingLicensed ? actualShareScaled : null,
    accountsTotal: total,
    accountsWithActualSpan: withSpan,
    accountsAssumed: assumedAccounts,
    assumedByCategory: [...byCategory.values()].sort((x, y) => x.code.localeCompare(y.code)),
  };
  const incomplete = (): BalanceFigures => ({ ...base, nrwVolume: null, nrwPercentScaled: null, status: "incomplete", flags: sorted(flags) });

  if (flags.has("no_bulk_meter") || flags.has("no_inlet") || flags.has("bulk_incomplete") || flags.has("billing_unlicensed") || flags.has("no_accounts")) return incomplete();
  if (net <= 0) {
    flags.add("zero_net_input");
    return incomplete();
  }
  const nrwVolume = net - authorised;
  const percent = scaledRatio(nrwVolume, net, 1_000_000); // percent x 10^4
  let status: NrwBalanceStatus = "ok";
  if (nrwVolume < 0) {
    status = "negative";
    flags.add("negative_balance");
  }
  if (coverageScaled !== null && coverageScaled < Math.round(input.minimumShare * 10_000)) {
    flags.add("low_coverage");
    if (status === "ok") status = "low_coverage";
  }
  return { ...base, nrwVolume, nrwPercentScaled: percent, status, flags: sorted(flags) };
}

const sorted = (flags: Set<NrwBalanceFlag>): NrwBalanceFlag[] => [...flags].sort();
