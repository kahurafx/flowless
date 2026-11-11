import { cancelApprovedReceipt, manualReceiptApproval, receiptCancellationApproval, recordApprovedReceipt } from "./manual";
import { receiptSetting } from "./receipts";
import type { KernelRegistrar } from "../../kernel/registrar";
import { processCallbackJob } from "./process-callback";
import { reconcileDayJob } from "./reconciliation";
import { reconciliationSetting } from "./reconcile";
import { paymentsReports } from "./reports";
import { pollingSetting, pollProviderJob } from "./polling";
import { statementFormatSetting } from "./statement-format";
import { statementFileSubject } from "./statements";
import { registerProviderReportSource } from "./provider-report";
import { statementReportSource } from "./statement-source";

/*
 * The Payments module's published interface (NF-30): what `root.ts` and the kernel registries
 * use, and what provider adapters, statement import and cashiers call. Payments reads other
 * modules only through their `index.ts` (Accounts' account lookups, Billing's `postPayment`
 * and `reversePayment`) and publishes its facts as events.
 */
export { paymentsRouter } from "./router";
export { ingestInputSchema, ingestPayment, type IngestInput, type IngestResult } from "./ingest";
export { postMatched, postFailureKey, type PostOutcome } from "./post";
export { reversePaymentEvent } from "./reverse";
export { listPayments, paymentCounts, paymentDetail, queueInputSchema, type PaymentDetail, type QueueItem } from "./queue";
export { moveTo, latestTransition } from "./store";
export { paymentRecorded, paymentStateChanged, receiptIssued } from "./events";
export { assignSuspense, rejectSuspense, listSuspense } from "./suspense";
export { recordManualReceipt, requestReceiptCancellation, manualReceiptApproval, receiptCancellationApproval, MANUAL_RECEIPT_KIND, RECEIPT_CANCELLATION_KIND } from "./manual";
export { allocateReceiptNumber, issueReceipt, receiptSetting } from "./receipts";

import { portalPaySetting } from "./portal-reads";
import { paymentsImportLoaders } from "./import";

// U-04: the customer portal's reads and its pay setting.
export { customerPayment, customerPaymentStatus, customerPayments, portalPaySchema, portalPaySetting, PORTAL_PAYMENT_STATUSES, PORTAL_PAYMENT_LABELS, type PortalPayment, type PortalPaymentDetail, type PortalPaymentScope, type PortalPaymentStatus, type PortalPaySetting } from "./portal-reads";

/** Payments' settings, approval kinds, outcome consumers the callback job (P6-4), the daily reconciliation job and its setting and reports (P6-6); called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(receiptSetting);
  kernel.setting(portalPaySetting);
  kernel.approval(manualReceiptApproval);
  kernel.approval(receiptCancellationApproval);
  kernel.consumer(recordApprovedReceipt);
  kernel.consumer(cancelApprovedReceipt);
  kernel.job(processCallbackJob);
  kernel.job(reconcileDayJob);
  for (const loader of paymentsImportLoaders) kernel.importLoader(loader);
  kernel.setting(reconciliationSetting);
  for (const report of paymentsReports) kernel.report(report);
  // P6-5: polling and statement import.
  kernel.setting(pollingSetting);
  kernel.setting(statementFormatSetting);
  kernel.job(pollProviderJob);
  kernel.fileSubject(statementFileSubject);
  // P6-5 feeds P6-8's reconciliation: imported bank statements are the provider side for the channels they cover.
  registerProviderReportSource(statementReportSource);
}

// Provider adapters, callbacks and credentials (P6-4): the web route handlers call `receiveCallback`.
export { receiveCallback, type CallbackInput, type CallbackResponse } from "./callbacks";
export { adapterFor, adapters, getHttp, setHttp, type HttpClient, type ProviderAdapter } from "./providers";
export { initiateStkPush } from "./stk";

// P-08 reconciliation (P6-6): the pure core, the day's pass, the scheduler, and the provider-report source P6-5 feeds.
export { reconcileCore, feeOf, type CoreInput, type CoreResult, type Item as ReconciliationItemResult } from "./reconcile-core";
export { reconcileDay, reconciliationSetting, type ReconcileSummary } from "./reconcile";
export { reconcileDayJob, scheduleReconciliation, acceptDiscrepancy } from "./reconciliation";
export { registerProviderReportSource, setProviderReportSources, providerReportSources, type ProviderReport, type ProviderReportSource, type ProviderReportContext } from "./provider-report";
export { paymentsReports, reconciliationSummary, reconciliationItems } from "./reports";
// P6-5 backstops: polling sweep (worker), statement import, claim by transaction code (Portal / Collections read).
export { sweepProviderPolling, pollingSetting, type PollSummary } from "./polling";
export { statementFormatSetting, parseStatement, type StatementFormat } from "./statement-format";
export { claimPayment, pendingClaimsByAccount, type ClaimInput, type ClaimResult, type PendingClaim } from "./claims";
export { commitStatement, previewStatement, stageStatement, type BatchSummary } from "./statements";
export { statementReportSource, STATEMENT_SOURCE_NAME } from "./statement-source";
