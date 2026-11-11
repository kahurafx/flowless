import type { KernelRegistrar } from "../../kernel/registrar";

/*
 * The Communications module's published interface (NF-30): what `root.ts` and the kernel
 * registries use. Other modules reach Communications only through `notify()` in the kernel
 * and the events below; this module reads no other module's tables.
 */
export { communicationsRouter } from "./router";
export { messageFallbackQueued, messageStateChanged } from "./events";

/** Consumers, settings and jobs for the kernel's registries; called in `wiring.ts`. C1 has none yet (C2 adds the delivery consumer and retry job). */
export function registerKernel(kernel: KernelRegistrar) {
  void kernel;
}
