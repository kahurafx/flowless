import { registerApproval } from "./approval-registry";
import { registerSetting } from "./config-registry";
import { registerConsumer } from "./consumers";
import { registerFileSubject } from "./file-subject-registry";
import { registerJob } from "./job-registry";
import { registerPublicEvent } from "./webhooks";
import { registerConsumer as addConsumer } from "./consumers";
import type { EventDef } from "./events";
import type { ModuleKey } from "@flowless/shared-types";
import { registerReport } from "./report-registry";
import { registerImportLoader } from "./import-loader-registry";

/**
 * What a module may add to the kernel's registries (K-05, K-08, K-09, K-10, X-01, NF-12).
 * Each module exports `registerKernel(kernel: KernelRegistrar)` from its `index.ts` and
 * `src/wiring.ts` calls it, so the kernel never imports a module. Registering the same
 * name, key or type twice throws.
 */
export interface KernelRegistrar {
  consumer: typeof registerConsumer;
  setting: typeof registerSetting;
  approval: typeof registerApproval;
  report: typeof registerReport;
  fileSubject: typeof registerFileSubject;
  job: typeof registerJob;
  /** Teaches the Migration module to import one entity (Q-03). */
  importLoader: typeof registerImportLoader;
  /** Makes an event subscribable by webhooks (K-11): adds its fan-out consumer and catalogue entry. */
  publicEvent<T>(event: EventDef<T>, module: ModuleKey | "kernel", label?: string): void;
}

export const kernelRegistrar: KernelRegistrar = {
  consumer: registerConsumer,
  setting: registerSetting,
  approval: registerApproval,
  report: registerReport,
  fileSubject: registerFileSubject,
  job: registerJob,
  importLoader: registerImportLoader,
  publicEvent: (event, module, label) => addConsumer(registerPublicEvent(event, module, label)),
};
