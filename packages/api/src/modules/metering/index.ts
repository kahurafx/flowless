import { meteringReports } from "./reports";
import { meteringDisagreementSetting } from "./disagreement-events";
import type { KernelRegistrar } from "../../kernel/registrar";
import { meteringImportLoaders } from "./import";
import { attemptFileSubject, readingFileSubject } from "./files";
import { meteringBulkSetting, meteringMissesSetting, meteringOutcomesSetting, meteringZeroSetting } from "./policy-settings";
import { closeAndOpenOnRelocation, registerPorts } from "./ports";
import { recordFromBulkJob } from "./bulk-jobs";
import { changeFromJob, installFromJob } from "./work-jobs";
import { meteringPhotosSetting, meteringValidationSetting } from "./settings";
import { checkReadingPhotoJob } from "./photo-rule";

/*
 * The Metering module's published interface (NF-30): what `root.ts` and the kernel registries
 * use, and what other modules may call. Others read readings only through the functions
 * below, with their own transaction, never from the `metering` schema.
 */
export { meteringRouter } from "./router";
export { meteringPhotosSchema, meteringPhotosSetting, meteringValidationSchema, meteringValidationSetting, type MeteringValidation } from "./settings";
// M-04: whether a reading needs a photo (the portal tells the customer).
export { readingPhotoRequired, type ReadingPhoto } from "./photo-rule";
export { meterInstalled, meterRemoved, meterReplaced, meterStatusChanged, readingRecorded, readingStatusChanged } from "./events";

// Derived reads for Billing and Phase 5 jobs (M-02, M-03): baseline, previous reading and units are computed, never stored.
export { latestActualReading, readingById, readingCountsByAccount, readingsFor, type ReadingsFor, type ReadingView } from "./reads";
// Billing's disconnection (B-12): the installed meter and the final reading.
export { currentMeterOf, meterInstalledAt, recordFinalReading } from "./final-reading";
export { finalReadingId } from "./job-readings";

// Pure rules, for tests and for clients that want to explain a flag.
export { blocks, expectedPerDay, validateReading, type ValidationInput, type ValidationResult } from "./validate";

// Outcomes and dispositions (M-06), visits and the derived miss counters (M-09), the eligibility snapshot (M-08), bulk schedules (M-12), handovers.
export { attemptsFor, dispositionFor, outcomeMapping, type AttemptView } from "./outcomes";
export { consecutiveEstimates, consecutiveMisses } from "./policy";
export { eligibilityOf, readingTasks, snapshotById, snapshotFor, takeSnapshot, type ReadingTask, type SnapshotRow, type SnapshotView } from "./eligibility";
export { bulkSchedule, type BulkDue } from "./bulk";
export { bulkJobId, recordFromBulkJob, sweepBulkReadingJobs } from "./bulk-jobs";
export { listHandovers, type HandoverView } from "./handover";
export { activeMeteredNoMeter, closeAndOpenOnRelocation, initialReadingSource, registerPorts } from "./ports";
export { BULK_TASK_MODES, type BulkTaskMode, meteringBulkSchema, meteringMissesSchema, meteringOutcomesSchema, meteringZeroSchema } from "./policy-settings";
export { eligibilitySnapshotTaken, estimateCapReached, missThresholdReached, readingAttempted, readingHandoverOpened, selfReadPromptDue, zeroConsumptionStreak } from "./events-policy";

/** Adds Metering's setting and file subject to the kernel's registries; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(meteringValidationSetting);
  kernel.setting(meteringPhotosSetting);
  kernel.setting(meteringOutcomesSetting);
  kernel.setting(meteringMissesSetting);
  kernel.setting(meteringZeroSetting);
  kernel.setting(meteringBulkSetting);
  kernel.setting(meteringDisagreementSetting);
  kernel.fileSubject(readingFileSubject);
  kernel.fileSubject(attemptFileSubject);
  for (const report of meteringReports) kernel.report(report);
  kernel.consumer(closeAndOpenOnRelocation);
  kernel.consumer(installFromJob);
  kernel.consumer(changeFromJob);
  kernel.consumer(recordFromBulkJob);
  kernel.job(checkReadingPhotoJob);
  for (const loader of meteringImportLoaders) kernel.importLoader(loader);
  registerPorts();
}

// Phase 8: installed customer meters with no trusted last reading (the NO_BASELINE hold, Q-08).
export { metersWithoutBaseline, type MeterWithoutBaseline } from "./import";

// X-01: the registered reports, for tests.
export { meteringReports } from "./reports";

// Phase 10 N2 (I-02, I-03): the installed meters by serial, for Inventory's gate and nightly check; the job consumers.
export { installedMeters, meterBySerial, supplyMeterPoints, type InstalledMeter } from "./installed";
export { changeFromJob, installFromJob, removeOnDisconnection } from "./work-jobs";

// Phase 11 NRW (R-01, M-12): what a DMA's bulk meters measured in a window, inlets minus outlets; which DMAs have bulk meters.
export { bulkInflow, dmasWithBulkMeters, type BulkInflow, type BulkMeterInflow, type DmaWithBulkMeters } from "./inflow";
export { inflowOver, netInflow, INFLOW_FLAGS, type InflowFlag, type InflowResult } from "./inflow-math";

// Phase 9 P4: customer readings and disagreements (U-01, M-03, M-11, D-02).
export { accountsWithOpenDisagreement, disagreementOfAnyReading, customerOutcomes, type CustomerReadingOutcome } from "./disagreement";
export { compareReadings, type Comparison, type ComparisonInput, type DisagreementConfig } from "./disagreement-math";
export { meteringDisagreementSchema, meteringDisagreementSetting, readingDisagreementOpened, readingDisagreementResolved, registerReadingBillingFacts, type ReadingBillingFacts } from "./disagreement-events";
export { customerMeters, customerReadings, submitCustomerReading, type CustomerMeter, type CustomerReadingRow, type CustomerScope } from "./customer-readings";
