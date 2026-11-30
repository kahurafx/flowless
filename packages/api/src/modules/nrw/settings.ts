import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";

/*
 * NRW settings (R-01, R-02; NF-32): per-organization configuration, versioned, read when a balance is built. Every field has a
 * default so a version stored earlier stays readable after a field is added.
 */

/**
 * R-02: units a month assumed for accounts that have no meter reading to bill (flat-rate and unmetered accounts), by Tariffs
 * category CODE. A category left out is not assumed: its accounts count as unmeasured consumption, never as a guess.
 */
export const nrwAssumedConsumptionSchema = z.object({
  unitsPerMonth: z.record(z.string().trim().min(1).max(64), z.number().min(0).max(1_000_000)).default({}),
});
export type NrwAssumedConsumption = z.infer<typeof nrwAssumedConsumptionSchema>;

export const nrwAssumedConsumptionSetting = defineSetting({
  key: "nrw.assumedConsumption",
  module: "nrw",
  label: "Assumed consumption",
  description: "Units a month assumed for flat-rate and unmetered accounts, by tariff category code. A category left out is not assumed.",
  schema: nrwAssumedConsumptionSchema,
  default: { unitsPerMonth: {} },
});

/**
 * R-01: the share of a DMA's accounts that must be covered before its balance is trusted: an actual bill spanning the whole window or an
 * assumed-consumption figure (an estimated-only, unbilled metered or uncategorised account is not covered). `assumptionHeavyShare` is
 * the share of billed authorised volume that may be assumed before the balance is flagged `assumption_heavy`.
 */
export const nrwCoverageSchema = z.object({
  minimumShare: z.number().min(0).max(1).default(0.8),
  assumptionHeavyShare: z.number().min(0).max(1).default(0.5),
});
export type NrwCoverage = z.infer<typeof nrwCoverageSchema>;

export const nrwCoverageSetting = defineSetting({
  key: "nrw.coverage",
  module: "nrw",
  label: "Coverage",
  description: "The least share of a DMA's accounts that must have an actual bill covering every day of the window, or an assumed-consumption figure, before its water balance is trusted; below it the balance is still shown, flagged as low coverage. A balance whose assumed consumption is more than the given share of its billed authorised volume is flagged as assumption heavy.",
  schema: nrwCoverageSchema,
  default: { minimumShare: 0.8, assumptionHeavyShare: 0.5 },
});

/**
 * R-02: loss components that no data can measure are assumptions the organization states. Meter under-registration is a percent
 * of billed actual consumption; data-handling error is a percent of billed authorised consumption. For both, null = not set (the
 * component is unavailable) and 0 = an explicit zero (the component is assumed, with no volume). A stored 0 of the first version
 * (which meant "not assumed") was moved to null by migration 0101.
 */
export const nrwLossAssumptionsSchema = z.object({
  meterUnderRegistrationPercent: z.number().min(0).max(100).nullable().default(null),
  dataHandlingErrorPercent: z.number().min(0).max(100).nullable().default(null),
});
export type NrwLossAssumptions = z.infer<typeof nrwLossAssumptionsSchema>;

export const nrwLossAssumptionsSetting = defineSetting({
  key: "nrw.lossAssumptions",
  module: "nrw",
  label: "Loss assumptions",
  description: "Percentages the organization assumes for apparent losses that nothing measures: meter under-registration and data-handling error. Left empty, a component is shown as unavailable; 0 is a stated zero.",
  schema: nrwLossAssumptionsSchema,
  default: { meterUnderRegistrationPercent: null, dataHandlingErrorPercent: null },
});

/** The length in days of the window a balance covers when the caller names none (null: the calendar month before today). */
export const nrwWindowsSchema = z.object({
  defaultDays: z.number().int().min(1).max(366).nullable().default(null),
});
export type NrwWindows = z.infer<typeof nrwWindowsSchema>;

export const nrwWindowsSetting = defineSetting({
  key: "nrw.windows",
  module: "nrw",
  label: "Balance windows",
  description: "The default length in days of the window a water balance covers. Empty: the previous calendar month.",
  schema: nrwWindowsSchema,
  default: { defaultDays: null },
});

/**
 * When the worker computes balances (R-01): `monthly` re-evaluates the latest window every day from `dayOfMonth`; `on_new_readings`
 * every day of the month. In both a new balance is stored only when the inputs changed (a new bulk reading, bill or setting). `off`
 * computes nothing on a schedule (a person can still run it, and Billing's documents still recompute windows already computed,
 * `recompute.ts`). The exception checks (overdue bulk reading, no bulk meter) run every day whatever the mode.
 */
export const NRW_SCHEDULE_MODES = ["off", "monthly", "on_new_readings"] as const;
export const nrwScheduleSchema = z.object({
  mode: z.enum(NRW_SCHEDULE_MODES).default("monthly"),
  dayOfMonth: z.number().int().min(1).max(28).default(2),
  /** Who the NRW exceptions are given to (NF-24); null: they wait in the team queue. A member who has left is ignored. */
  ownerUserId: z.uuid().nullable().default(null),
});
export type NrwSchedule = z.infer<typeof nrwScheduleSchema>;

export const nrwScheduleSetting = defineSetting({
  key: "nrw.schedule",
  module: "nrw",
  label: "Balance schedule",
  description: "When water balances are computed by themselves: monthly, or after new readings and bills arrive.",
  schema: nrwScheduleSchema,
  default: { mode: "monthly", dayOfMonth: 2, ownerUserId: null },
});
