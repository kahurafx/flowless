import type { KernelRegistrar } from "../../kernel/registrar";
import { nrwAssumedConsumptionSetting, nrwCoverageSetting, nrwLossAssumptionsSetting, nrwWindowsSetting } from "./settings";

/*
 * The NRW module's published interface (NF-30). Step 1 of Phase 11 holds only its settings; the water balance, its router and
 * its reports come in later steps. The module reads other modules only through their `index.ts` (Metering's `bulkInflow`,
 * Accounts' `dmaMembership`, Billing's `billedUnitsByAccount`).
 */
export {
  nrwAssumedConsumptionSchema,
  nrwAssumedConsumptionSetting,
  nrwCoverageSchema,
  nrwCoverageSetting,
  nrwLossAssumptionsSchema,
  nrwLossAssumptionsSetting,
  nrwWindowsSchema,
  nrwWindowsSetting,
  type NrwAssumedConsumption,
  type NrwCoverage,
  type NrwLossAssumptions,
  type NrwWindows,
} from "./settings";

/** Adds NRW's settings to the kernel's registry; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(nrwAssumedConsumptionSetting);
  kernel.setting(nrwCoverageSetting);
  kernel.setting(nrwLossAssumptionsSetting);
  kernel.setting(nrwWindowsSetting);
}
