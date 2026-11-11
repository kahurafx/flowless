import { SMS_PROVIDERS } from "@flowless/shared-types";
import { z } from "zod";
import { procedureEnv } from "../../kernel/action-env";
import { listCredentials, rotateCallbackSecret, setCredentials, setEnabled } from "./credentials";
import { router } from "../../trpc";
import { communicationsProcedures as p } from "./procedures";
import { listFallback, listMessages, listMessagesInput, walletBalance } from "./service";

/**
 * The Communications router (N-01, N-04, N-05), mounted at `communications`. C1 has the read
 * side only; sending, campaigns and top-ups arrive with the delivery pipeline.
 */
const provider = z.enum(SMS_PROVIDERS);
const reason = z.string().trim().max(500).default("");

export const communicationsRouter = router({
  /** N-02: per-organization SMS provider credentials. Masks only; the callback token is returned once, when created or rotated. */
  providers: router({
    list: p.configure.query(({ ctx }) => listCredentials(ctx.tx)),
    set: p.configure
      .input(z.object({ provider, credentials: z.unknown(), expectedVersion: z.number().int().min(0), reason }))
      .mutation(({ ctx, input }) => setCredentials(procedureEnv(ctx), input.provider, input.credentials, input.reason, input.expectedVersion)),
    setEnabled: p.configure.input(z.object({ provider, enabled: z.boolean(), reason })).mutation(({ ctx, input }) => setEnabled(procedureEnv(ctx), input.provider, input.enabled, input.reason)),
    rotateCallbackSecret: p.configure.input(z.object({ provider, reason })).mutation(({ ctx, input }) => rotateCallbackSecret(procedureEnv(ctx), input.provider, input.reason)),
  }),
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
