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
export { paymentRecorded, paymentStateChanged } from "./events";

/** Payments adds nothing to the kernel's registries yet (adapters, polling and reconciliation jobs come later in Phase 6); called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  void kernel;
}
