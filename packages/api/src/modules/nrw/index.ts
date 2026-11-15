import type { KernelRegistrar } from "../../kernel/registrar";
import { computeJob } from "./jobs";
import { recomputeOnDocumentIssued, recomputeOnDocumentReversed } from "./recompute";
import { nrwReports } from "./reports";
import { nrwAssumedConsumptionSetting, nrwCoverageSetting, nrwLossAssumptionsSetting, nrwScheduleSetting, nrwWindowsSetting } from "./settings";

/*
 * The NRW module's published interface (NF-30). The module reads other modules only through their `index.ts` (Metering's
 * `bulkInflow`, `dmasWithBulkMeters`, `installedMeters`, `supplyMeterPoints` and `bulkSchedule`; Accounts' `dmaMembership`;
 * Billing's `billedUnitsByAccount`; Tariffs' category reads) and names DMAs through the kernel's areas, never GIS tables.
 */
export { nrwRouter } from "./router";
export { computeBalances, defaultWindow, type BalanceRunRow, type ComputedBalance } from "./balance";
export { computeBalance, ENGINE_VERSION, formatMilli, formatScaled4, type BalanceFigures, type EngineInput } from "./balance-engine";
export { balanceComputed } from "./events";
export { computeJob, scheduleNrw } from "./jobs";
export { computedWindowsOverlapping, recomputeOnDocumentIssued, recomputeOnDocumentReversed } from "./recompute";
// X-01: the registered reports, for tests.
export { balanceByDma, nrwReports } from "./reports";
export { syncNrwExceptions } from "./exceptions";
export { computeLosses, LOSS_ENGINE_VERSION, percentOf, type LossFigures, type LossInput } from "./loss-engine";
export {
  nrwAssumedConsumptionSchema,
  nrwAssumedConsumptionSetting,
  nrwCoverageSchema,
  nrwCoverageSetting,
  nrwLossAssumptionsSchema,
  nrwLossAssumptionsSetting,
  nrwScheduleSchema,
  nrwScheduleSetting,
  nrwWindowsSchema,
  nrwWindowsSetting,
  type NrwAssumedConsumption,
  type NrwCoverage,
  type NrwLossAssumptions,
  type NrwSchedule,
  type NrwWindows,
} from "./settings";

/** Adds NRW's settings and its daily job to the kernel's registries; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(nrwAssumedConsumptionSetting);
  kernel.setting(nrwCoverageSetting);
  kernel.setting(nrwLossAssumptionsSetting);
  kernel.setting(nrwWindowsSetting);
  kernel.setting(nrwScheduleSetting);
  kernel.job(computeJob);
  kernel.consumer(recomputeOnDocumentIssued);
  kernel.consumer(recomputeOnDocumentReversed);
  for (const report of nrwReports) kernel.report(report);
}
