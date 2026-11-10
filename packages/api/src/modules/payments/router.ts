import { z } from "zod";
import { procedureEnv } from "../../kernel/action-env";
import { router } from "../../trpc";
import { paymentsProcedures as p } from "./procedures";
import { paymentCounts, paymentDetail, listPayments, queueInputSchema } from "./queue";
import { postMatched } from "./post";
import { cancelInputSchema, manualReceiptInputSchema, recordManualReceipt, requestReceiptCancellation } from "./manual";
import { assignInputSchema, assignSuspense, listSuspense, rejectInputSchema, rejectSuspense } from "./suspense";
import { reverseInputSchema, reversePaymentEvent } from "./reverse";

const idInput = z.object({ paymentEventId: z.uuid() });

/**
 * The Payments router (P-02, P-03, P-05), mounted at `payments`: the queue of every payment in
 * every state, a payment's detail with its transition history and staff-only candidates,
 * counts per state, posting again, and reversal.
 */
export const paymentsRouter = router({
  queue: p.read.input(queueInputSchema.default({ limit: 50 })).query(({ ctx, input }) => listPayments(ctx.tx, ctx.viewer, input)),
  counts: p.read.query(({ ctx }) => paymentCounts(ctx.tx, ctx.viewer)),
  get: p.read.input(idInput).query(({ ctx, input }) => paymentDetail(ctx.tx, ctx.viewer, input.paymentEventId)),
  /** Posts a matched payment again (for one that stayed matched after a failure). Idempotent. */
  retryPosting: p.allocate.input(idInput).mutation(async ({ ctx, input }) => {
    await paymentDetail(ctx.tx, ctx.viewer, input.paymentEventId); // scope check, NOT_FOUND when not visible
    return postMatched(procedureEnv(ctx), input.paymentEventId);
  }),
  reverse: p.reverse.input(reverseInputSchema).mutation(async ({ ctx, input }) => {
    await paymentDetail(ctx.tx, ctx.viewer, input.paymentEventId);
    return reversePaymentEvent(procedureEnv(ctx), input);
  }),
  /** The suspense queue (P-06): unmatched payments, oldest first, with age, owner and staff-only candidates. */
  suspense: router({
    list: p.read.input(z.object({ limit: z.number().int().min(1).max(200).default(50) }).default({ limit: 50 })).query(({ ctx, input }) => listSuspense(ctx.tx, ctx.viewer, input.limit)),
    /** Assigns an unmatched payment to an account staff chose, with a reason, then posts it. Nothing is ever assigned by itself. */
    assign: p.allocate.input(assignInputSchema).mutation(async ({ ctx, input }) => {
      await paymentDetail(ctx.tx, ctx.viewer, input.paymentEventId);
      return assignSuspense(procedureEnv(ctx), ctx.viewer, input);
    }),
    /** Refuses an unmatched payment with a reason. */
    reject: p.reverse.input(rejectInputSchema).mutation(async ({ ctx, input }) => {
      await paymentDetail(ctx.tx, ctx.viewer, input.paymentEventId);
      return rejectSuspense(procedureEnv(ctx), input);
    }),
  }),
  receipts: router({
    /** P-09: a cashier records cash, cheque or bulk with channel and reference. Large ones wait for approval. */
    record: p.receipt.input(manualReceiptInputSchema).mutation(({ ctx, input }) => recordManualReceipt(procedureEnv(ctx), input, (def, req) => ctx.requestApproval(def, req))),
    /** Asks to cancel a receipt; the payment is reversed only after the approval (`approvals.approve`). */
    requestCancellation: p.receipt.input(cancelInputSchema).mutation(async ({ ctx, input }) => {
      await paymentDetail(ctx.tx, ctx.viewer, input.paymentEventId);
      return requestReceiptCancellation(procedureEnv(ctx), input, (def, req) => ctx.requestApproval(def, req));
    }),
  }),
});
