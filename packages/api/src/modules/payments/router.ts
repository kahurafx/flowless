import { z } from "zod";
import { procedureEnv } from "../../kernel/action-env";
import { router } from "../../trpc";
import { paymentsProcedures as p } from "./procedures";
import { paymentCounts, paymentDetail, listPayments, queueInputSchema } from "./queue";
import { postMatched } from "./post";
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
});
