import type { KernelRegistrar } from "../../kernel/registrar";
import { importFileSubject } from "./batches";
import { releaseOnVerifiedReading } from "./baseline";
import { commitJob } from "./commit";
import { stageJob, validateJob } from "./jobs";
import { parallelRunLoader, parallelRunSetting } from "./parallel-run";

/*
 * The Migration module's published interface (NF-30): the router for `root.ts` and `registerKernel` for `wiring.ts`.
 * The pipeline is generic; other modules teach it their entities by registering a loader
 * (`kernel.importLoader(...)` from their own `registerKernel`, see `kernel/import-loader-registry.ts`).
 * Migration reads no other module's tables.
 */
export { migrationRouter } from "./router";
export { stageBatch } from "./stage";
export { validateBatch, dryRun } from "./validate";
export { commitBatch } from "./commit";
export { rollbackBatch } from "./rollback";
export { reconciliationReport, readiness, type ReconciliationRow } from "./reconciliation";
export { scanNoBaseline, noBaselineKey } from "./baseline";
export { parallelRunReport, parallelRunCsv, parallelRunSetting, type ParallelRunReport } from "./parallel-run";
export { replayVerification, type ReplayReport } from "./replay";

/** The file subject for uploads and the pipeline's jobs; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.fileSubject(importFileSubject);
  kernel.job(stageJob);
  kernel.job(validateJob);
  kernel.job(commitJob);
  kernel.consumer(releaseOnVerifiedReading);
  kernel.setting(parallelRunSetting);
  // Q-10: the comparison-only entity belongs to this module (it writes only its own table).
  kernel.importLoader(parallelRunLoader);
}
