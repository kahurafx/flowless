import {
  NRW_BILLED_MISSING_FLAGS,
  NRW_SYSTEM_INPUT_MISSING_FLAGS,
  todayIn,
  type NrwBalanceFlag,
  type NrwBalanceStatus,
  type NrwLossCode,
  type NrwLossComponentView,
  type NrwLossStatus,
  type NrwTrendInput,
} from "@flowless/shared-types";

/*
 * Non-revenue water screens (R-01, R-02): labels, plain-language reasons and number formatting. Pure.
 * Volumes arrive as exact decimal strings (three places) and are formatted from the text, never through a float;
 * a figure the data cannot support is null and is shown as "n/a" or "Unavailable", never as 0.
 */

type Tone = "success" | "warning" | "info" | "destructive" | "secondary" | "outline";

export const NRW_STATUS_LABELS: Record<NrwBalanceStatus, string> = {
  ok: "Complete",
  low_coverage: "Low coverage",
  incomplete: "Incomplete",
  negative: "Negative",
};
export const NRW_STATUS_TONES: Record<NrwBalanceStatus, Tone> = { ok: "success", low_coverage: "warning", incomplete: "secondary", negative: "destructive" };

/** What each status means for the reader, in one sentence. */
export const NRW_STATUS_MEANINGS: Record<NrwBalanceStatus, string> = {
  ok: "Every input is in and enough accounts were billed from actual readings or have an assumed consumption, so the figure can be trusted.",
  low_coverage: "The figure is worked out, but too few accounts have an actual bill for the whole window or an assumed consumption; read it as a rough guide.",
  incomplete: "Something needed for the balance is missing, so no NRW figure is given.",
  negative: "More water was billed than entered the DMA. Check the bulk meter and the bills before relying on any figure.",
};

export const NRW_FLAG_REASONS: Record<NrwBalanceFlag, string> = {
  no_bulk_meter: "No bulk meter is installed in this DMA.",
  no_inlet: "The DMA has no inlet meter, so the water entering it is not measured.",
  bulk_incomplete: "The bulk meters' readings do not cover the whole window.",
  bulk_stale: "A bulk meter has not been read recently.",
  bulk_no_actual_reading: "A bulk meter has no actual reading in the window, only estimates.",
  unconfirmed_drop: "A bulk meter's reading dropped and the drop is not yet confirmed.",
  negative_balance: "Billed consumption is higher than the water that entered the DMA.",
  low_coverage: "Fewer accounts than the minimum share have an actual bill for the whole window or an assumed consumption.",
  no_accounts: "No accounts that are billed for consumption sit in this DMA.",
  billing_unlicensed: "Billing is not licensed, so nothing billed can be counted.",
  estimated_billing: "Some billed consumption is estimated, not read.",
  assumed_consumption: "Some consumption is assumed for accounts with no meter.",
  assumption_heavy: "Assumed consumption is more than the configured share of the billed authorised volume, so the figure leans on assumptions.",
  category_without_assumption: "Unmetered accounts in a category with no assumed consumption are left out.",
  unknown_assumed_category: "An assumed consumption is set for a category that no longer exists.",
  multi_dma_account: "An account with service points in more than one DMA is shared between them.",
  metered_account_unbilled: "A metered account has no bill in the window, which lowers coverage.",
  zero_net_input: "No water entered the DMA in the window, or no more than left it.",
  negative_real_loss: "The assumed apparent losses are larger than the NRW volume, so the real-loss remainder is negative.",
};

/** A reason for each flag, in plain words; a flag this version does not know is named, never dropped. */
export function flagReasons(flags: readonly string[]): string[] {
  return flags.map((f) => (f in NRW_FLAG_REASONS ? NRW_FLAG_REASONS[f as NrwBalanceFlag] : `Noted: ${f.replaceAll("_", " ")}.`));
}

export const LOSS_LABELS: Record<NrwLossCode, string> = {
  unauthorised_consumption: "Unauthorised consumption",
  meter_inaccuracy: "Customer meter inaccuracy",
  data_handling: "Data handling errors",
  unbilled_metered: "Unbilled metered consumption",
  real_losses: "Real losses (leaks and bursts)",
};
export const LOSS_STATUS_LABELS: Record<NrwLossStatus, string> = { measured: "Measured", estimated: "Estimated", assumed: "Assumed", unavailable: "Unavailable" };
export const LOSS_STATUS_TONES: Record<NrwLossStatus, Tone> = { measured: "success", estimated: "info", assumed: "warning", unavailable: "secondary" };

export const lossLabel = (code: string): string => (code in LOSS_LABELS ? LOSS_LABELS[code as NrwLossCode] : code.replaceAll("_", " "));
export const lossStatusLabel = (status: string): string => (status in LOSS_STATUS_LABELS ? LOSS_STATUS_LABELS[status as NrwLossStatus] : status);
export const lossStatusTone = (status: string): Tone => (status in LOSS_STATUS_TONES ? LOSS_STATUS_TONES[status as NrwLossStatus] : "outline");

export const statusLabel = (status: string): string => (status in NRW_STATUS_LABELS ? NRW_STATUS_LABELS[status as NrwBalanceStatus] : status);
export const statusTone = (status: string): Tone => (status in NRW_STATUS_TONES ? NRW_STATUS_TONES[status as NrwBalanceStatus] : "outline");

/* ---------- numbers ---------- */

// Intl takes an exact decimal string; the cast is only for the older lib typing.
const exact = (text: string) => text as unknown as number;

/** A volume in cubic metres from its exact decimal text, three places; null is "n/a" (callers say "Unavailable" where that is the truth). */
export function formatVolume(value: string | null | undefined, locale: string): string {
  if (value === null || value === undefined) return "n/a";
  return `${new Intl.NumberFormat(locale, { minimumFractionDigits: 3, maximumFractionDigits: 3 }).format(exact(value))} m³`;
}

/** A volume of a balance: "Unavailable" when its input is missing, never 0. A measured zero is formatted as zero. */
export function formatBalanceVolume(value: string | null, locale: string): string {
  return value === null ? "Unavailable" : formatVolume(value, locale);
}

/** Why the system input or the billed figures of a balance are unavailable, naming the missing input; undefined when neither flag applies. */
export function missingInputReason(flags: readonly string[], figure: "systemInput" | "billed"): string | undefined {
  const set: readonly NrwBalanceFlag[] = figure === "systemInput" ? NRW_SYSTEM_INPUT_MISSING_FLAGS : NRW_BILLED_MISSING_FLAGS;
  const found = set.filter((f) => flags.includes(f));
  return found.length ? found.map((f) => NRW_FLAG_REASONS[f]).join(" ") : undefined;
}

/**
 * The NRW percent. A balance with no percent (incomplete) shows "n/a". A balance flagged low coverage never looks precise:
 * a whole number with "about". A negative balance keeps its sign. Otherwise one decimal place.
 */
export function formatNrwPercent(percent: string | null | undefined, status: string, locale: string): string {
  if (percent === null || percent === undefined || status === "incomplete") return "n/a";
  if (status === "low_coverage") return `about ${new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(exact(percent))}%`;
  return `${new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(exact(percent))}%`;
}

/**
 * Coverage is a share from 0 to 1 (four places); shown as a percent with one decimal. From engine 3 it counts accounts with an actual bill
 * for the whole window or an assumed consumption, and the actual-only share is the second figure; a run of engine 1 or 2 has only the
 * actual-only share (`coverageCountsAssumed` false), so say which one is shown.
 */
export function coverageNote(b: { coverageCountsAssumed: boolean; actualShare: string | null }, locale: string): string {
  return b.coverageCountsAssumed ? `${formatCoverage(b.actualShare, locale)} actual bills` : "actual bills only (older run)";
}
export function formatCoverage(share: string | null | undefined, locale: string): string {
  if (share === null || share === undefined) return "n/a";
  return new Intl.NumberFormat(locale, { style: "percent", minimumFractionDigits: 0, maximumFractionDigits: 1 }).format(exact(share));
}

/** "2025-02-01" to "2025-02-28" as one phrase in the organization's locale. */
export function windowLabel(from: string, to: string, locale: string): string {
  const fmt = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });
  const a = fmt.format(new Date(`${from}T00:00:00Z`));
  const b = fmt.format(new Date(`${to}T00:00:00Z`));
  return from === to ? a : `${a} to ${b}`;
}

const DAY_MS = 86_400_000;
/** How long ago a balance was computed, in calendar days of the organization ("Today", "1 day ago"). */
export function runAge(computedAt: Date, now: Date, timeZone: string): { days: number; label: string } {
  const day = (at: Date) => Date.parse(todayIn(timeZone, at));
  const days = Math.max(0, (day(now) - day(computedAt)) / DAY_MS);
  return { days, label: days === 0 ? "Today" : days === 1 ? "1 day ago" : `${days} days ago` };
}

/* ---------- exact totals ---------- */

const milli = (v: string): bigint => {
  const neg = v.startsWith("-");
  const [whole = "0", frac = ""] = v.replace("-", "").split(".");
  const n = BigInt(whole || "0") * 1000n + BigInt(frac.padEnd(3, "0").slice(0, 3) || "0");
  return neg ? -n : n;
};
const fromMilli = (m: bigint) => `${m < 0n ? "-" : ""}${(m < 0n ? -m : m) / 1000n}.${String((m < 0n ? -m : m) % 1000n).padStart(3, "0")}`;

export type ComponentView = NrwLossComponentView;

/** The apparent total counts only the available components; those with no data are listed apart, never counted as 0. Null when there is nothing to total. */
export function componentTotals(components: readonly ComponentView[]): { apparent: string | null; real: string | null; apparentUnavailable: string[] } {
  const apparent = components.filter((c) => c.category === "apparent");
  const available = apparent.filter((c) => c.volume !== null);
  return {
    apparent: available.length ? fromMilli(available.reduce((s, c) => s + milli(c.volume!), 0n)) : null,
    real: components.find((c) => c.category === "real")?.volume ?? null,
    apparentUnavailable: apparent.filter((c) => c.volume === null).map((c) => c.code),
  };
}

/* ---------- the trend ---------- */

export type TrendInput = NrwTrendInput;
export interface TrendPoint {
  windowFrom: string;
  windowTo: string;
  /** Null: no figure (incomplete); drawn as a gap, never as zero. */
  percent: number | null;
  status: string;
}

/** History comes newest first; a chart reads oldest to newest. The float is for drawing only. */
export function trendPoints(history: readonly TrendInput[]): TrendPoint[] {
  return [...history]
    .reverse()
    .map((h) => ({ windowFrom: h.windowFrom, windowTo: h.windowTo, percent: h.nrwPercent === null || h.status === "incomplete" ? null : Number(h.nrwPercent), status: h.status }));
}

/** Nice axis bounds around the plotted percents, always including 0 so a negative balance has room. */
export function trendBounds(points: readonly TrendPoint[]): { min: number; max: number } {
  const values = points.flatMap((p) => (p.percent === null ? [] : [p.percent]));
  const lo = Math.min(0, ...values);
  const hi = Math.max(0, ...values);
  const step = hi - lo > 50 ? 20 : hi - lo > 20 ? 10 : 5;
  return { min: Math.floor(lo / step) * step, max: Math.max(Math.ceil(hi / step) * step, step) };
}

/** What a screen reader hears for the trend chart. */
export function trendSummary(points: readonly TrendPoint[], locale: string): string {
  const plotted = points.filter((p) => p.percent !== null);
  if (plotted.length === 0) return "No window has an NRW figure yet.";
  const first = plotted[0]!;
  const last = plotted[plotted.length - 1]!;
  const f = (p: TrendPoint) => formatNrwPercent(String(p.percent), p.status, locale);
  const gaps = points.length - plotted.length;
  return `NRW as a percent of net input over ${points.length} windows: ${f(first)} in the first, ${f(last)} in the latest.${gaps ? ` ${gaps} window${gaps === 1 ? " has" : "s have"} no figure.` : ""}`;
}

/* ---------- running a balance ---------- */

export function computeMessage(result: { balances: readonly { replayed: boolean }[] }): string {
  const one = result.balances[0];
  if (!one) return "Nothing to compute: no balance could be worked out for this DMA.";
  return one.replayed ? "Nothing has changed since the last computation, so the existing balance was kept." : "A new balance was computed.";
}

/* ---------- what a balance was computed from (`balance_run.inputs`, read defensively: the shape belongs to the engine version) ---------- */

export interface BulkMeterView {
  serial: string;
  direction: string;
  volume: number | null;
  coveredDays: number | null;
  flags: string[];
}

const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function bulkMetersOf(inputs: unknown): BulkMeterView[] {
  const list = record(inputs).bulkMeters;
  if (!Array.isArray(list)) return [];
  return list.map((m) => {
    const r = record(m);
    return {
      serial: typeof r.serial === "string" ? r.serial : "Unknown meter",
      direction: typeof r.direction === "string" ? r.direction : "",
      // No day measured is no volume, also where an older run stored 0.
      volume: typeof r.volume === "number" && r.coveredDays !== 0 ? r.volume : null,
      coveredDays: typeof r.coveredDays === "number" ? r.coveredDays : null,
      flags: Array.isArray(r.flags) ? r.flags.filter((f): f is string => typeof f === "string") : [],
    };
  });
}

export const directionLabel = (d: string) => (d === "inlet" ? "Inlet" : d === "outlet" ? "Outlet" : d || "Direction not set");
export const meterFlagLabel = (f: string) => f.replaceAll("_", " ");

export interface InputNotes {
  minimumShare: number | null;
  assumptionHeavyShare: number | null;
  accountsConsidered: number | null;
  ambiguousCases: number;
  unknownAssumedCodes: string[];
}

export function inputNotesOf(inputs: unknown): InputNotes {
  const r = record(inputs);
  return {
    minimumShare: typeof r.minimumShare === "number" ? r.minimumShare : null,
    assumptionHeavyShare: typeof r.assumptionHeavyShare === "number" ? r.assumptionHeavyShare : null,
    accountsConsidered: typeof r.accountsConsidered === "number" ? r.accountsConsidered : null,
    ambiguousCases: typeof r.ambiguousCases === "number" ? r.ambiguousCases : 0,
    unknownAssumedCodes: Array.isArray(r.unknownAssumedCodes) ? r.unknownAssumedCodes.filter((c): c is string => typeof c === "string") : [],
  };
}

/** A loss component's detail as short readable facts (counts and notes), never raw JSON. */
export function detailFacts(detail: unknown): string[] {
  const r = record(detail);
  const out: string[] = [];
  const num = (k: string) => (typeof r[k] === "number" ? (r[k] as number) : null);
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const cases = num("cases");
  if (cases !== null) out.push(`${plural(cases, "revenue-protection case", "revenue-protection cases")} opened in the window`);
  const without = num("casesWithoutVolume");
  if (without !== null && without > 0) out.push(`${without} of them ${without === 1 ? "has" : "have"} no assessed units, so no volume is stated`);
  const findings = num("inspectionFindings");
  if (findings !== null) out.push(`${plural(findings, "illegal-connection finding", "illegal-connection findings")} from inspections (counted, not added)`);
  const leaks = num("leakJobsPlacedOnDma");
  if (leaks !== null) out.push(`${plural(leaks, "leak job", "leak jobs")} placed on this DMA (context, not subtracted)`);
  const metered = num("meteredAccountsWithNothingBilled");
  if (metered !== null) out.push(`${plural(metered, "metered account", "metered accounts")} with nothing billed`);
  if (r.negative === true) out.push("The assumed losses are larger than the NRW volume, so the remainder is negative and is shown as it is");
  if (Array.isArray(r.apparentUnavailable) && r.apparentUnavailable.length) out.push(`Not counted, no data: ${r.apparentUnavailable.map((c) => lossLabel(String(c)).toLowerCase()).join(", ")}`);
  return out;
}
