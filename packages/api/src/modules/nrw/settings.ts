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

/** R-01: the share of a DMA's accounts (and of the window) that must have billed or assumed consumption before its balance is trusted. */
export const nrwCoverageSchema = z.object({
  minimumShare: z.number().min(0).max(1).default(0.8),
});
export type NrwCoverage = z.infer<typeof nrwCoverageSchema>;

export const nrwCoverageSetting = defineSetting({
  key: "nrw.coverage",
  module: "nrw",
  label: "Coverage",
  description: "The least share of a DMA's accounts that must have consumption for the window before its water balance is shown as complete.",
  schema: nrwCoverageSchema,
  default: { minimumShare: 0.8 },
});

/**
 * R-02: loss components that no data can measure are assumptions the organization states. Meter under-registration is a percent
 * of billed metered consumption (0 = not assumed, so the component is unavailable); data-handling error is a percent of billed
 * consumption (null = not assumed).
 */
export const nrwLossAssumptionsSchema = z.object({
  meterUnderRegistrationPercent: z.number().min(0).max(100).default(0),
  dataHandlingErrorPercent: z.number().min(0).max(100).nullable().default(null),
});
export type NrwLossAssumptions = z.infer<typeof nrwLossAssumptionsSchema>;

export const nrwLossAssumptionsSetting = defineSetting({
  key: "nrw.lossAssumptions",
  module: "nrw",
  label: "Loss assumptions",
  description: "Percentages the organization assumes for apparent losses that nothing measures: meter under-registration and data-handling error. Left at zero or empty, those components are shown as unavailable.",
  schema: nrwLossAssumptionsSchema,
  default: { meterUnderRegistrationPercent: 0, dataHandlingErrorPercent: null },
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
