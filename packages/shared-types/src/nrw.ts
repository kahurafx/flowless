/**
 * NRW vocabulary (R-01), shared by the API, the database check constraints and the web.
 *
 * A water balance is a snapshot per DMA and window. `ok`: complete and trusted; `low_coverage`: computed but fewer accounts than the
 * organization's minimum share have an actual bill spanning the window (the percent is shown, flagged); `incomplete`: the inflow or
 * the billing side is missing, so there is no percent; `negative`: billed consumption exceeds the net input (never clamped).
 */
export const NRW_BALANCE_STATUSES = ["ok", "low_coverage", "incomplete", "negative"] as const;
export type NrwBalanceStatus = (typeof NRW_BALANCE_STATUSES)[number];

/** Why a balance is not plain `ok`, or what the reader should know about it. A balance carries any number of them. */
export const NRW_BALANCE_FLAGS = [
  "no_bulk_meter",
  "no_inlet",
  "bulk_incomplete",
  "bulk_stale",
  "bulk_no_actual_reading",
  "unconfirmed_drop",
  "negative_balance",
  "low_coverage",
  "no_accounts",
  "billing_unlicensed",
  "estimated_billing",
  "assumed_consumption",
  "assumption_heavy",
  "category_without_assumption",
  "unknown_assumed_category",
  "multi_dma_account",
  "metered_account_unbilled",
  "zero_net_input",
  "negative_real_loss",
] as const;
export type NrwBalanceFlag = (typeof NRW_BALANCE_FLAGS)[number];

/**
 * The figures of a balance that its flags say are unavailable (null, never 0) because an input is missing: `systemInput` (inlet,
 * outlet and net) when the bulk meters did not measure the whole window; `billed` (actual, estimated, authorised, and the two loss
 * percentages' bases) when Billing is not licensed or there are no accounts; `assumed` when there are no accounts. The one rule for
 * the engine and for reading runs stored before it (engine 1 to 3 stored 0 there). A net input of 0 over a fully measured window is
 * none of these: it is a measured zero.
 */
export function nrwMissingInputs(flags: readonly string[]): { systemInput: boolean; billed: boolean; assumed: boolean } {
  const has = (set: readonly string[]) => set.some((f) => flags.includes(f));
  return { systemInput: has(NRW_SYSTEM_INPUT_MISSING_FLAGS), billed: has(NRW_BILLED_MISSING_FLAGS), assumed: has(NRW_ASSUMED_MISSING_FLAGS) };
}
export const NRW_SYSTEM_INPUT_MISSING_FLAGS = ["no_bulk_meter", "no_inlet", "bulk_incomplete"] as const satisfies readonly NrwBalanceFlag[];
export const NRW_BILLED_MISSING_FLAGS = ["billing_unlicensed", "no_accounts"] as const satisfies readonly NrwBalanceFlag[];
export const NRW_ASSUMED_MISSING_FLAGS = ["no_accounts"] as const satisfies readonly NrwBalanceFlag[];

export const NRW_TRIGGERS = ["manual", "schedule"] as const;
export type NrwTrigger = (typeof NRW_TRIGGERS)[number];

/**
 * The loss breakdown under the NRW figure (R-02, IWA style). Apparent losses are what reached customers or the books without being
 * billed (unauthorised use, meters reading low, data errors, readings never billed); real losses are the physical remainder.
 * A component the data cannot support is `unavailable` (volume null), never 0.
 */
export const NRW_LOSS_CATEGORIES = ["apparent", "real"] as const;
export type NrwLossCategory = (typeof NRW_LOSS_CATEGORIES)[number];

export const NRW_LOSS_CODES = ["unauthorised_consumption", "meter_inaccuracy", "data_handling", "unbilled_metered", "real_losses"] as const;
export type NrwLossCode = (typeof NRW_LOSS_CODES)[number];

/** `measured`: counted from records; `estimated`: derived from records with a stated method; `assumed`: the organization's own percentage; `unavailable`: no data. */
export const NRW_LOSS_STATUSES = ["measured", "estimated", "assumed", "unavailable"] as const;
export type NrwLossStatus = (typeof NRW_LOSS_STATUSES)[number];

/** A loss component as the screens and `nrw.balance.get` carry it; `volume` is an exact decimal string, null exactly when `status` is `unavailable`. */
export interface NrwLossComponentView {
  code: string;
  category: string;
  volume: string | null;
  status: string;
  source: string;
  detail: unknown;
}

/** What the trend needs of a balance in the history. */
export interface NrwTrendInput {
  windowFrom: string;
  windowTo: string;
  nrwPercent: string | null;
  status: string;
}
