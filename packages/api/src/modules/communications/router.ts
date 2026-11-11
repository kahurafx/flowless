import { z } from "zod";
import { router } from "../../trpc";
import { communicationsProcedures as p } from "./procedures";
import { listFallback, listMessages, listMessagesInput, walletBalance } from "./service";

/**
 * The Communications router (N-01, N-04, N-05), mounted at `communications`. C1 has the read
 * side only; sending, campaigns and top-ups arrive with the delivery pipeline.
 */
export const communicationsRouter = router({
  messages: router({
    list: p.read.input(listMessagesInput.optional()).query(({ ctx, input }) => listMessages(ctx.tx, input ?? listMessagesInput.parse({}))),
  }),
  wallet: router({
    balance: p.read.query(({ ctx }) => walletBalance(ctx.tx)),
  }),
  fallback: router({
    list: p.read.input(z.object({ limit: z.number().int().min(1).max(200).default(100) }).optional()).query(({ ctx, input }) => listFallback(ctx.tx, input?.limit ?? 100)),
  }),
});
