import type { KernelRegistrar } from "../../kernel/registrar";
import { recordWriteOffDecision as writeOffConsumer, writeOffApproval as writeOffKind } from "./approvals";
import { accountsImportLoaders } from "./import";
import { findingsReport, summaryReport } from "./data-quality-queries";
import { activationSetting as activation, applicationSetting as application, dataQualitySetting as dataQuality, membershipSetting as membership, numberingSetting as numbering, statusRulesSetting as statusRules } from "./settings";
import { surveyApproval as surveyKind } from "./survey-approval";
import { disconnectFromJob, reconnectFromJob } from "./service-jobs";
import { applySurveyOutcome as surveyConsumer, recordRelocationFromJob as relocationConsumer, recordSurveyFromJob as surveyJobConsumer } from "./work-kinds";

/*
 * The Accounts module's published interface (NF-30): what `root.ts`, the kernel registries
 * and the worker use. Other modules learn about customers, accounts and service points
 * through the events below; Tariffs resolves an account's opaque `category_id` through its
 * own interface, and Accounts never reads another module's tables. Later modules plug facts
 * into the lifecycle through the ports at the bottom (gate sources, the termination check).
 */
export { accountsRouter } from "./router";
export { activationSetting, applicationSetting, membershipSetting, numberingSetting, statusRulesSetting } from "./settings";
export {
  accountActivated,
  accountOpened,
  accountStatusChanged,
  accountTerminated,
  customerCreated,
  servicePointCreated,
  serviceStatusChanged,
} from "./events";
// Relocation (C-09): Metering closes and opens meters when it is completed.
export { servicePointRelocated } from "./events-changes";
export {
  checkDigitOf,
  childAccountNumber,
  formatAccountNumber,
  hasValidCheckDigit,
  isValidAccountNumber,
  numberingFormatSchema,
  parseAccountNumber,
  type NumberingFormat,
} from "./numbering";

// Billing's reads and system steps (P4-4): status, charges applying now, scope visibility, application invoice and payment references.
export { accountStatusOf, accountVisibleTo, chargesApplyingTo, recordApplicationInvoiced, recordApplicationPaid, routeServicePointFacts, serviceStateFacts, servicePointCards, servicePointOf, servicePointsOf, servicePointOwners, visibleAccountIds, type AccountStatusView, type RouteServicePointFact, type ServiceStateFact, type ServicePointCard, type ServicePointView } from "./billing-reads";
export type { Viewer } from "./access";
// Payments (P-03): match on an account number; phone and name candidates are for staff display only.
export { accountContacts, type AccountContact } from "./contact-reads";
export { accountByNumber, accountCandidates, accountRefsById, normalizeAccountNumber, type AccountCandidate, type AccountRef } from "./payment-reads";
// The status command as a published step (B-12): Billing's disconnection and reconnection drive it as the actor.
export { runCommand as runStatusCommand, type CommandRequest as StatusCommandRequest, type CommandResult as StatusCommandResult } from "./commands";

// B-12 month-open review (Collections): the disconnect and reconnect commands in a window, scoped to the viewer.
export { serviceCommandsBetween, serviceJobCommandId, type ServiceCommandFact, type ServiceCommandFilter, type ServiceCommandKind } from "./service-commands";

// Charges by status (C-04): Billing asks what applies to an account in its status.
export { chargeTypeApplies, chargesApplying, statusRuleTable, DEFAULT_STATUS_RULES, type ChargesApplying, type StatusRules } from "./status-rules";

// Activation (C-06): the pure rules, the registry for other modules' facts, and the auto-mode recheck.
export { evaluateGates, gateList, hasPaymentGate, type ActivationConfig, type GateEvaluation, type GateFact, type GateResult } from "./gates";
export { registerGateSource, type GateSource } from "./sources";
export { recheckActivation } from "./auto-activation";
export { sweepStaleAccounts } from "./stale";

// Data quality (C-12): the catalogue lives in shared-types; the setting, the reports, the Metering port and the exception sweep are here.
export { dataQualitySetting } from "./settings";
export { dataQualityConfigSchema, type DataQualityConfig } from "./data-quality-config";
export { findingsReport as dataQualityFindingsReport, summaryReport as dataQualitySummaryReport } from "./data-quality-queries";
export { sweepDataQuality, dataQualityKey } from "./data-quality-sweep";
export { registerDataQualitySource, type DataQualitySource } from "./sources";
// The resolvers, so a module can test its own port registration end to end (they apply the licence check).
export { dataQualitySourceIds, gatherFacts, handOverReadings, hasGateSource } from "./sources";

// The state machine (C-03), pure: for UIs that show which commands apply.
export { planCommand, STATUS_COMMANDS, type AccountState, type StatusCommand } from "./lifecycle";

// Termination (C-11): Billing registers the ledger check in Phase 4; the write-off approval and its consumer.
export { registerTerminationCheck, registerWriteOffAcceptor, type TerminationCheck, type WriteOffAcceptor } from "./sources";
export type { Position } from "./termination";
export { recordWriteOffDecision, writeOffApproval } from "./approvals";
export { WRITE_OFF_KIND } from "./termination";
// D-05: zone and category of accounts, for debtor ageing.
export { accountPlacements, type AccountPlacement } from "./placements-read";
// B-12 final bill: the months an account was in a status in which the organization bills (C-04), from the command log.
export { billingMonthsOf } from "./billable-months";
// Phase 11 NRW (R-01): the service points and accounts in each DMA as they are now (no as-of history).
export { dmaMembership, type DmaServicePoint } from "./dma-membership";

// The application workflow (C-05): the pure stage machine, the survey approval and the Work Orders hand-off.
export { ADVANCE_ACTIONS, activeStages, applicationConfigSchema, isFinalStage, nextStage, planAdvance, planEnd, type AdvanceAction, type ApplicationConfig } from "./application-stages";
export { surveyApproval, SURVEY_APPROVAL_KIND } from "./survey-approval";
export { ACCOUNTS_WORK_KINDS, accountsAssetResolver, applySurveyOutcome, connectionSurveyCapture, recordRelocationFromJob, recordSurveyFromJob, register, relocationCapture } from "./work-kinds";

// Memberships (C-07): Billing reads the class to price a child's connection fee.
export { membershipFor, type MembershipView } from "./memberships";
export { membershipConfigSchema, type MembershipConfig } from "./membership";

// The customer portal (Phase 9 P2): customer-scoped reads; each takes the viewer's customer ids and returns nothing of anyone else's.
export { customersByPhone, customerPhoneState, heldPeriods, portalAccounts, portalCustomers, type HeldPeriod, type PortalAccount, type PortalCustomer } from "./portal-reads";

// Succession and change of name (C-08, C-10): who held an account when (`holderAt`, for Billing's split), and the Ledger and Metering ports.
export { holderAt, holdersOf, type HolderPeriod } from "./holders";
export {
  registerBalanceTransfer,
  registerReadingHandover,
  type BalanceTransfer,
  type BalanceTransferRequest,
  type ReadingHandover,
  type ReadingHandoverRequest,
} from "./sources";

/** Adds Accounts' settings, approval kinds, consumers and reports to the kernel's registries; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(numbering);
  kernel.setting(statusRules);
  kernel.setting(activation);
  kernel.setting(application);
  kernel.setting(membership);
  kernel.setting(dataQuality);
  kernel.approval(writeOffKind);
  kernel.approval(surveyKind);
  kernel.consumer(writeOffConsumer);
  kernel.consumer(surveyConsumer);
  kernel.consumer(surveyJobConsumer);
  kernel.consumer(relocationConsumer);
  kernel.consumer(disconnectFromJob);
  kernel.consumer(reconnectFromJob);
  kernel.report(summaryReport);
  kernel.report(findingsReport);
  for (const loader of accountsImportLoaders) kernel.importLoader(loader);
}

// Disconnection and reconnection jobs (D-03): Collections registers the guard that decides whether a finished job still applies.
export { registerServiceJobGuard, registerServiceJobApplier, type ServiceJobApplication, type ServiceJobApplier, WORK_ORDER_DISCONNECTION, WORK_ORDER_RECONNECTION, type ServiceJobCompletion, type ServiceJobDecision, type ServiceJobGuard } from "./service-jobs";
