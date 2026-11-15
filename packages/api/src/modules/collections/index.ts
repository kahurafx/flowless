import type { KernelRegistrar } from "../../kernel/registrar";
import { registerServiceJobGuard } from "../accounts";
import { evaluateJob } from "./jobs";
import { applyRebateOutcome, openDisputesOf, recordInspectionFinding, releaseCancelledInspection } from "./disputes";
import { disputeRebateApproval, disputesSetting } from "./dispute-policy";
import { registerOpenDisputeAccounts } from "./ports";
import { closeRequestOnCancel, reconnectionSetting as reconnection, serviceJobGuard as guard } from "./service-requests";
import { collectionsReports } from "./reports";
import { registerWriteOffAcceptor } from "../accounts";
import { acceptsAsTerminationWriteOff, applyWaiverDecision, applyWriteOffDecision } from "./write-offs";
import { ageingSetting, penaltyWaiverApproval, writeOffApproval, writeOffSetting } from "./write-off-config";
import { commitmentsSetting, includeImportedSetting, rulesSetting } from "./settings";

/*
 * The Collections module's published interface (NF-30): what `root.ts`, the kernel registries, the worker and the
 * later Work Orders (N5), Disputes (N6) and write-off (N7) steps use. Collections reads arrears and payments only
 * through Billing's published reads, and exclusions only through the published reads of Payments and Metering
 * (while licensed) and the Disputes port; it reads no other module's tables.
 */
export { createCollectionsRouter } from "./router";
export { disconnectionCsv, holdCheck, serviceJobGuard, reconnectionSetting, stillOwing } from "./service-requests";
export { commitmentClosed, commitmentCreated, commitmentDefaulted, taskChanged, taskCreated } from "./events";
export { collectionsReports, collectorWorklist } from "./reports";
export { evaluateJob, scheduleCollections } from "./jobs";
export { runEvaluation, gatherFacts, type EvaluationResult } from "./evaluate";
export { checkCommitments, goodStandingByAccount } from "./commitments";
export { disconnectionList, DISCONNECTION_PAGE, type DisconnectionList, type DisconnectionEntry } from "./disconnection";
export { ageAccount, bucketsFor, capToBalance, bucketIndex, daysPastDue, ageingSchema, type AgeItem, type AgedFigures, type Bucket } from "./ageing";
export { debtorAgeing, ageingCsv, type AgeingReport, type AgeingRow } from "./ageing-report";
export { attemptPost, requestWriteOff, statusOf as writeOffStatusOf, writeOffRequested, writeOffPosted, writeOffFailed } from "./write-offs";
export { ageingSetting, penaltyWaiverApproval, PENALTY_WAIVER_KIND, writeOffApproval, WRITE_OFF_KIND, writeOffSetting } from "./write-off-config";
export { exclusionsFor, type Exclusion } from "./exclusions";
export { finalBillReview, reviewInput as finalBillReviewInput, type FinalBillReview, type FinalBillReviewRow } from "./final-bill-review";
export { openDisputeAccounts, registerOpenDisputeAccounts, type OpenDispute, type OpenDisputeAccounts } from "./ports";
export { evaluateAccount, evaluateAll, rulesSchema, stagesFor, type ArrearsFact, type CollectionRules, type Stage } from "./rules";
export { goodStanding, standingOf, statusOf } from "./standing";
export { commitmentsSetting, includeImportedSetting, rulesSetting } from "./settings";
// D-04: disputes and rebates.
export { applyRebateOutcome, openDisputesOf, postRebate, recordInspectionFinding, releaseCancelledInspection, inspectionPending } from "./disputes";
export { computeRebate, disputeRebateApproval, disputesSchema, disputesSetting, DISPUTE_REBATE_KIND, type DisputesPolicy } from "./dispute-policy";
export { disputeClosed, disputeDecided, disputeOpened } from "./events";

/** The settings and the daily job; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(rulesSetting);
  kernel.setting(commitmentsSetting);
  kernel.setting(includeImportedSetting);
  kernel.setting(reconnection);
  kernel.consumer(closeRequestOnCancel);
  // D-05, D-06: write-off and waiver reasons, ageing buckets, the two approval kinds and their outcome consumers.
  kernel.setting(writeOffSetting);
  kernel.setting(ageingSetting);
  kernel.approval(writeOffApproval);
  kernel.approval(penaltyWaiverApproval);
  kernel.consumer(applyWriteOffDecision);
  kernel.consumer(applyWaiverDecision);
  // A write-off approved here serves as the approval a termination cites (C-11), while Collections is licensed.
  registerWriteOffAcceptor(acceptsAsTerminationWriteOff, { requires: ["collections"] });
  kernel.setting(disputesSetting);
  kernel.approval(disputeRebateApproval);
  kernel.consumer(applyRebateOutcome);
  kernel.consumer(recordInspectionFinding);
  kernel.consumer(releaseCancelledInspection);
  registerServiceJobGuard(guard, { requires: ["collections"] });
  registerOpenDisputeAccounts(openDisputesOf, { requires: ["collections"] });
  kernel.job(evaluateJob);
  for (const report of collectionsReports) kernel.report(report);
}
