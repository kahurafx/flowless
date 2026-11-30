/* How a job's result is worded (W-01, M-12). The stored values are the same for every kind. */

import { NOT_DONE_READING_LABEL, type WorkOrderOutcome } from "@flowless/shared-types";

const OUTCOME_LABEL: Record<WorkOrderOutcome, string> = { done: "Done", partial: "Partly done", no_fault: "No fault found" };

/** A `captureOnlyWhenDone` kind (a reading job) never says a fault was looked for, or that a reading was taken when it was not. */
export const outcomeLabel = (outcome: WorkOrderOutcome, kind: { captureOnlyWhenDone: boolean } | null | undefined) =>
  (kind?.captureOnlyWhenDone ? NOT_DONE_READING_LABEL[outcome] : undefined) ?? OUTCOME_LABEL[outcome];
