import type { KernelRegistrar } from "../../kernel/registrar";
import { chargeMaterialsConsumed } from "./charging";
import { materialChargingSetting } from "./charging-settings";
import { consistencySetting } from "./consistency-settings";
import { registerPorts } from "./ports";
import { custodyOnChange, custodyOnInstallation, removeMeterOnDisconnection } from "./work-jobs";
import { valuationSetting } from "./settings";

/*
 * The Inventory module's published interface (NF-30): what `root.ts`, the kernel registries, the worker and
 * the later Work Orders and Billing hooks use. Other modules reach Inventory only through this file and its
 * events; Inventory reads no other module's tables (crews, work orders and service points are opaque ids).
 */
export { inventoryRouter } from "./router";
export { lowStock, serialMoved, stockMoved } from "./events";
export { sweepLowStock, syncLowStock } from "./low-stock";
export { recordMovement, reverseMovement, type MovementRequest } from "./movements";
export { moveSerial, registerSerials, getSerial, currentOf } from "./serials";
export { listPositions, bookOf, findHolder, holderLocation, type Holder, type Place } from "./store";
export { valuationReport } from "./valuation";
export { valuationSetting } from "./settings";
export { consistencySetting, consistencySettingSchema, type ConsistencySetting } from "./consistency-settings";
export { checkMeterConsistency, consistencyKey, findings as consistencyFindings, sweepMeterConsistency } from "./consistency";
export { everInstalledAt, installedAtServicePoints, removedAtServicePoints, statusOfSerials, type MeterRemovalFact } from "./installed";
export { custodyOnChange, custodyOnInstallation, removeMeterOnDisconnection } from "./work-jobs";
export { meterInstalledSource } from "./ports";
export { chargeConsumption, chargeKey, chargeMaterialsConsumed, retryCharge, reverseConsumption, reversalKey } from "./charging";
export { materialChargingSchema, materialChargingSetting, type MaterialChargingSetting } from "./charging-settings";
export { materialPricing, type PricingInput } from "./charging-pricing";

/** The valuation and consistency settings, the meter job consumers and the `meter_installed` gate; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(valuationSetting);
  kernel.setting(consistencySetting);
  kernel.setting(materialChargingSetting);
  kernel.consumer(chargeMaterialsConsumed);
  kernel.consumer(custodyOnInstallation);
  kernel.consumer(custodyOnChange);
  kernel.consumer(removeMeterOnDisconnection);
  registerPorts();
}
