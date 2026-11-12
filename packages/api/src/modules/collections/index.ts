import type { KernelRegistrar } from "../../kernel/registrar";
import { registerServiceJobGuard } from "../accounts";
import { evaluateJob } from "./jobs";
import { closeRequestOnCancel, reconnectionSetting as reconnection, serviceJobGuard as guard } from "./service-requests";
import { collectionsReports } from "./reports";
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
export { exclusionsFor, type Exclusion } from "./exclusions";
export { openDisputeAccounts, registerOpenDisputeAccounts, type OpenDispute, type OpenDisputeAccounts } from "./ports";
export { evaluateAccount, evaluateAll, rulesSchema, stagesFor, type ArrearsFact, type CollectionRules, type Stage } from "./rules";
export { goodStanding, standingOf, statusOf } from "./standing";
export { commitmentsSetting, includeImportedSetting, rulesSetting } from "./settings";

/** The settings and the daily job; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(rulesSetting);
  kernel.setting(commitmentsSetting);
  kernel.setting(includeImportedSetting);
  kernel.setting(reconnection);
  kernel.consumer(closeRequestOnCancel);
  registerServiceJobGuard(guard, { requires: ["collections"] });
  kernel.job(evaluateJob);
  for (const report of collectionsReports) kernel.report(report);
}
