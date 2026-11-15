import type { KernelRegistrar } from "../../kernel/registrar";
import { adjustmentApproval as adjustmentKind, correctionApproval as correctionKind } from "./approvals";
import { correctionSettings } from "./correction-policy";
import { correctionNeededOnRecorded, correctionNeededOnStatus } from "./correction-needed";
import { revenueProtectionSetting } from "./cases";
import { billAccountJob, billOnReading } from "./bill-job";
import { billingImportLoaders } from "./import";
import { registerPorts } from "./ports";
import { billingReports } from "./reports";
import { billingCycleSetting, billingReviewSetting } from "./cycle-settings";
import { paymentPolicySetting } from "./allocation";
import { billingPolicySetting as policy } from "./settings";
import { finalBillSetting } from "./final-timing";

/*
 * The Billing module's published interface (NF-30): what `root.ts` and the kernel registries
 * use, and what other modules may call. `registerKernel` also registers Billing's side of the
 * Accounts and Tariffs ports (`ports.ts`). Billing reads other modules only through their
 * `index.ts`, and publishes its facts as events.
 */
export { billingRouter } from "./router";
export { adjustmentApproval, ADJUSTMENT_APPROVAL_KIND } from "./approvals";
export { billingPolicySchema, billingPolicySetting, type BillingPolicy } from "./settings";
export { billingCycleSchema, billingCycleSetting, billingReviewSchema, billingReviewSetting } from "./cycle-settings";
export { cycleClosed, cycleOpened, cycleOutcomeRecorded, cycleStateChanged } from "./cycle-events";
export { billAccount } from "./bill-account";
export { billAccountJob, billOnReading } from "./bill-job";
export { enqueueCycleJobs } from "./cycle-enqueue";
export { analyseReadings, type RunReading } from "./run-input";
export { completenessOf, type Completeness } from "./completeness";
export { nextState, planClose, planMove } from "./cycle-machine";
export { reviewBucket, sampleSelection } from "./cycle-review";
// B-15: the period a closed cycle locks, for a module that must refuse or flag a posting into it.
export { assertPeriodOpen, lockingCycle, monthsCovered } from "./period-lock";
// B-12, B-14, B-19: disconnection, corrections and revenue-protection cases.
export { disconnect, reconnect, derivedId, FinalBillBlocked } from "./disconnections";
// B-12: the field flow's published entry points and the pending queue (billing.finalBill timing).
export { recordFieldDisconnection, recordFieldReconnection, fieldDisconnectionInput, type FieldDisconnectionInput, type FieldDisconnectionResult } from "./final-pending";
export { decideFinalBill, finalBillSchema, finalBillSetting, type FinalBillSetting } from "./final-timing";
export { finalBillPending, finalBillResolved } from "./events";
export { finalBillFactsForEvents, finalHistoryAvailable, reconnectionCasesFor, type FinalBillDocumentFact, type FinalBillEventFact, type ReconnectionCaseFact } from "./final-review-facts";
export { listPending as listFinalBillsPending, pendingForEvent as finalBillPendingForEvent, type PendingStatus as FinalBillPendingStatus, type PendingView as FinalBillPendingView } from "./final-queue";
export { correctionPath, correctionSettings, graceEnd, isLargeDeviation, renderTemplate } from "./correction-policy";
export { proposeCorrection, postCorrection } from "./corrections";
export { openCase, revenueProtectionSetting } from "./cases";
export { NRW_CASE_KINDS, revenueCasesInWindow, type RevenueCaseFact } from "./case-reads";
export { correctionApproval, CORRECTION_APPROVAL_KIND } from "./approvals";
// X-01: the registered reports, for tests.
export { billingReports } from "./reports";
export { billHeld, documentIssued, documentReversed } from "./events";
// N-03: the invoices a cycle produced, for Communications' bill campaigns.
export { cycleInvoiceFacts, type CycleInvoiceFact } from "./cycle-invoices";

// Derived reads for other modules (Collections, Payments, the portal): always from ledger entries, with the caller's transaction.
export { accountBalance, accountStatement } from "./reads";

// U-04: the customer portal's reads (bills, statement, balance and ageing), confined to the viewer's accounts and held periods.
export {
  AGEING_BUCKETS,
  INVOICE_STATUSES,
  customerAccountPosition,
  customerInvoice,
  customerInvoices,
  customerStatement,
  type InvoiceStatus,
  type PortalAccountPosition,
  type PortalAccountScope,
  type PortalInvoice,
  type PortalInvoiceDetail,
  type PortalInvoiceLine,
  type PortalStatementRow,
} from "./portal-reads";

// P-04, B-17: posting a payment against the receivable with its allocations, and its mirror reversal (Payments calls these).
export { postPayment, reversePayment, paymentPostings, type PaymentPosting, type PostPaymentInput, type PostedPayment, type ReversePaymentInput, type ReversedPayment } from "./payments";
export { paymentPolicySchema, paymentPolicySetting, planAllocation, explicitAllocation } from "./allocation";
export { openDocuments } from "./open-items";

// D-01, D-02: Collections reads arrears (native vs imported) and the payments received against a commitment.
export { overdueArrears, paymentsReceived, type OverdueArrears, type PaymentReceived } from "./arrears-reads";

// Phase 8 (Q-03 to Q-07): imported opening balances and history. `legacyLedgerSummary` is the derived per-account figure the
// reconciliation gate (M5) compares with the legacy closing balance; `legacyWindowOf` is an account's cutover window.
export { billingImportLoaders } from "./import";
export { assertInLegacyWindow, legacyAdjustments, legacyLedgerSummary, legacyWindowOf, type LegacyLedgerRow, type LegacyWindow } from "./legacy";

// Phase 8 M6 (Q-10, NF-61): what Flowless billed in a window, and the imported invoices with their lines, for the parallel-run report and replay.
export { importedInvoices, periodBillingFacts, type ImportedInvoice, type ImportedInvoiceLine, type PeriodBillingFact } from "./parallel-reads";
export { billedUnitsByAccount, type BilledUnitsByAccount } from "./billed-units";
export { billedUnitsOver, type BilledLine, type BilledUnits } from "./billed-units-math";

// Phase 8 M5 (Q-06): the explicit legacy-variance line that closes a reconciliation difference, and its reversal.
export { acceptLegacyVariance, legacyVariances, reverseLegacyVariance, type AcceptVarianceInput, type VarianceView } from "./legacy-variance";

// The ports Billing fills (P4-4), for tests that reset and restore them.
export { balanceTransfer, closedPeriodSource, connectionPosition, paymentThresholdSource, registerPorts, terminationCheck } from "./ports";

/** Adds Billing's setting and approval kind to the kernel's registries; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(policy);
  kernel.setting(paymentPolicySetting);
  kernel.setting(billingCycleSetting);
  kernel.setting(billingReviewSetting);
  kernel.setting(correctionSettings);
  kernel.setting(revenueProtectionSetting);
  kernel.setting(finalBillSetting);
  kernel.approval(adjustmentKind);
  kernel.approval(correctionKind);
  kernel.consumer(correctionNeededOnRecorded);
  kernel.consumer(correctionNeededOnStatus);
  kernel.job(billAccountJob);
  kernel.consumer(billOnReading);
  for (const loader of billingImportLoaders) kernel.importLoader(loader);
  for (const report of billingReports) kernel.report(report);
  // Accounts' termination check, payment gate and balance transfer (each `requires: ["billing"]`) and Tariffs' closed-period source.
  registerPorts();
}

// Phase 10 N7 (D-05, D-06): write-off and penalty waiver as typed credits, and the open items by due date for debtor ageing.
export { postWriteOff, writeOffPosition, WRITE_OFF_POSTING_KINDS, type WriteOffInput, type WriteOffPosition, type WriteOffPostingKind, type WriteOffResult } from "./write-off";
export { planPenaltyWaiver, planWriteOff, waivable, type OpenItem, type Share } from "./write-off-plan";
export { agedBalances, type AgedAccount, type AgedItem } from "./aged-items";

// Phase 10 N3 (I-05): a one-off charge to an account (Inventory's material consumed on a job) and its mirror reversal.
export { ONE_OFF_CHARGE_TYPES, postOneOffCharge, reverseOneOffCharge, type OneOffChargeInput, type OneOffChargeResult, type ReverseOneOffInput } from "./one-off";
export { oneOffAmount, quantityMilli, roundHalfUp, type OneOffPricing } from "./one-off-pricing";

// Phase 10 N6 (D-04): a credit note another module had approved under its own K-05 kind (a dispute rebate), and the bill facts a rebate is computed on.
export { postApprovedCredit, billFacts, type ApprovedCreditInput, type ApprovedCreditResult, type BillFacts } from "./notes";
