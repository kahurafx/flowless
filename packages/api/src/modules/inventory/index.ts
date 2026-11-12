import type { KernelRegistrar } from "../../kernel/registrar";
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

/** The valuation setting; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(valuationSetting);
}
