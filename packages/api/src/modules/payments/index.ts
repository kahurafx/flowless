import { cancelApprovedReceipt, manualReceiptApproval, receiptCancellationApproval, recordApprovedReceipt } from "./manual";
import { receiptSetting } from "./receipts";
import type { KernelRegistrar } from "../../kernel/registrar";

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

/** Payments' settings, approval kinds and their outcome consumers; called in `wiring.ts`. Adapters, polling and reconciliation jobs come later in Phase 6. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(receiptSetting);
  kernel.approval(manualReceiptApproval);
  kernel.approval(receiptCancellationApproval);
  kernel.consumer(recordApprovedReceipt);
  kernel.consumer(cancelApprovedReceipt);
}
