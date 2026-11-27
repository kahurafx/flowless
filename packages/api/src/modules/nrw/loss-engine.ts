import type { NrwLossCategory, NrwLossCode, NrwLossStatus } from "@flowless/shared-types";
import { scaledRatio, toMilli } from "./balance-engine";

/*
 * The loss breakdown under the NRW figure (R-02, IWA style), pure: no I/O. Volumes are integer thousandths ("milli") like the balance.
 *
 *   NRW volume = apparent losses + real losses
 *   real losses = NRW volume - the sum of the AVAILABLE apparent components      (the owner's rule: real is the remainder)
 *
 * A component with no data is `unavailable` with a null volume, never 0, and is left out of every sum. Only an explicit zero percent
 * is a stated zero (`assumed`, volume 0). If the apparent components exceed the NRW volume the remainder is negative: it is kept
 * (never clamped) and `negativeReal` is raised so the assumptions get reviewed.
 */

export const LOSS_ENGINE_VERSION = 2;

export interface LossCaseInput {
  caseId: string;
  /** Units the office assessed for the case, null when it gave none. */
  assessedUnits: number | null;
}

export interface LossInput {
  /** The balance's NRW volume, milli; null when the balance is incomplete. */
  nrwVolume: number | null;
  /** Milli; null when there is no billed consumption to take a percentage of (Billing unlicensed, no accounts). */
  billedMeteredActual: number | null;
  billedAuthorisedTotal: number | null;
  billingLicensed: boolean;
  /** Percent, null = not set, 0 = an explicit zero. */
  meterUnderRegistrationPercent: number | null;
  dataHandlingErrorPercent: number | null;
  /** Revenue-protection cases (Billing) opened in the window for accounts of the DMA; null: Billing is not licensed. */
  cases: readonly LossCaseInput[] | null;
  /** Completed illegal-connection inspections with a positive finding (Work Orders); null: not licensed. Context only. */
  inspectionFindings: number | null;
  /** Leak or main-break jobs placed on the DMA (Work Orders); null: not licensed. Context only, never subtracted. */
  leakJobs: number | null;
  /** Metered accounts of the DMA with nothing billed in the window. */
  meteredUnbilledAccounts: number;
}

export interface LossComponentFigure {
  code: NrwLossCode;
  category: NrwLossCategory;
  /** Milli; null exactly when the status is `unavailable`. */
  volume: number | null;
  status: NrwLossStatus;
  source: string;
  detail: Record<string, unknown>;
}

export interface LossFigures {
  components: LossComponentFigure[];
  /** Sum of the available apparent volumes, milli. */
  apparentTotal: number;
  apparentAvailable: NrwLossCode[];
  apparentUnavailable: NrwLossCode[];
  /** The real-loss remainder is below zero while the balance itself is not negative. */
  negativeReal: boolean;
}

const unavailable = (code: NrwLossCode, category: NrwLossCategory, source: string, detail: Record<string, unknown> = {}): LossComponentFigure => ({ code, category, volume: null, status: "unavailable", source, detail });

/** A percent (any number, four places kept) of a milli base, rounded half away from zero. */
export function percentOf(baseMilli: number, percent: number): number {
  return scaledRatio(baseMilli, 1_000_000, Math.round(percent * 10_000));
}

function unauthorised(input: LossInput): LossComponentFigure {
  const source = "Billing revenue-protection cases (unauthorised or terminated-but-consuming) opened in the window";
  if (input.cases === null) return unavailable("unauthorised_consumption", "apparent", "Billing is not licensed", { inspectionFindings: input.inspectionFindings });
  const detailBase = { cases: input.cases.length, inspectionFindings: input.inspectionFindings };
  if (input.cases.length === 0) return unavailable("unauthorised_consumption", "apparent", `${source}: none recorded`, detailBase);
  const withUnits = input.cases.filter((c) => c.assessedUnits !== null);
  if (withUnits.length < input.cases.length) {
    return unavailable("unauthorised_consumption", "apparent", `${source}: some have no assessed units, so the volume is not stated`, {
      ...detailBase,
      casesWithoutVolume: input.cases.length - withUnits.length,
      assessedMilliOfOthers: withUnits.reduce((s, c) => s + toMilli(c.assessedUnits!), 0),
    });
  }
  const total = withUnits.reduce((s, c) => s + toMilli(c.assessedUnits!), 0);
  return { code: "unauthorised_consumption", category: "apparent", volume: total, status: "estimated", source, detail: { ...detailBase, caseIds: input.cases.map((c) => c.caseId).sort() } };
}

function percentComponent(code: NrwLossCode, percent: number | null, base: number | null, billingLicensed: boolean, what: string, source: string): LossComponentFigure {
  if (!billingLicensed) return unavailable(code, "apparent", "Billing is not licensed");
  if (percent === null) return unavailable(code, "apparent", `${source}: not set in the loss assumptions`);
  if (base === null) return unavailable(code, "apparent", `${source}: there is no ${what} to take a percentage of`);
  return { code, category: "apparent", volume: percentOf(base, percent), status: "assumed", source: `${source}: ${percent} percent of ${what}`, detail: { percent, baseMilli: base } };
}

export function computeLosses(input: LossInput): LossFigures {
  const apparent: LossComponentFigure[] = [
    unauthorised(input),
    percentComponent("meter_inaccuracy", input.meterUnderRegistrationPercent, input.billedMeteredActual, input.billingLicensed, "billed actual consumption", "Assumed meter under-registration"),
    percentComponent("data_handling", input.dataHandlingErrorPercent, input.billedAuthorisedTotal, input.billingLicensed, "billed authorised consumption", "Assumed data-handling error"),
    // Billing publishes no read of held bills or unbilled readings, so the component cannot be measured; the count of metered
    // accounts with nothing billed is the only trace and is kept as context.
    unavailable("unbilled_metered", "apparent", "No published read of held bills or unbilled readings", { meteredAccountsWithNothingBilled: input.meteredUnbilledAccounts }),
  ];
  const available = apparent.filter((c) => c.volume !== null);
  const apparentTotal = available.reduce((s, c) => s + c.volume!, 0);
  const missing = apparent.filter((c) => c.volume === null).map((c) => c.code);

  const leakContext = { leakJobsPlacedOnDma: input.leakJobs };
  let real: LossComponentFigure;
  let negativeReal = false;
  if (input.nrwVolume === null) {
    real = unavailable("real_losses", "real", "The water balance is incomplete, so there is no NRW volume to take the remainder from", leakContext);
  } else {
    const volume = input.nrwVolume - apparentTotal;
    negativeReal = input.nrwVolume >= 0 && volume < 0;
    real = {
      code: "real_losses",
      category: "real",
      volume,
      status: "estimated",
      source: "NRW volume less the available apparent components (the remainder)",
      detail: { ...leakContext, nrwVolumeMilli: input.nrwVolume, apparentTotalMilli: apparentTotal, apparentUnavailable: missing, negative: volume < 0 },
    };
  }
  return { components: [...apparent, real], apparentTotal, apparentAvailable: available.map((c) => c.code), apparentUnavailable: missing, negativeReal };
}
