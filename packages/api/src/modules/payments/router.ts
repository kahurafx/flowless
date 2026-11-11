import { PAYMENT_PROVIDERS } from "@flowless/db/schema/payments";
import { z } from "zod";
import { procedureEnv } from "../../kernel/action-env";
import { router } from "../../trpc";
import { credentialHistory, listCredentials, rotateCallbackSecret, setCredentials, setEnabled } from "./credentials";
import { initiateStkPush, stkInputSchema } from "./stk";
import { paymentsProcedures as p } from "./procedures";
import { paymentCounts, paymentDetail, listPayments, queueInputSchema } from "./queue";
import { postMatched } from "./post";
import { cancelInputSchema, manualReceiptInputSchema, recordManualReceipt, requestReceiptCancellation } from "./manual";
import { assignInputSchema, assignSuspense, listSuspense, rejectInputSchema, rejectSuspense } from "./suspense";
import { acceptDiscrepancy, acceptInput, dailySummary, listRuns, runDetail, runDetailInput, runsInput, summaryInput } from "./reconciliation";
import { dayInput, reconcileDay } from "./reconcile";
import { todayIn } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { readSetting } from "../../kernel/config-store";
import { regionalSetting } from "../../kernel/regional";
import { claimInputSchema, claimPayment, confirmClaim, decideClaimSchema, listClaims, listClaimsSchema, rejectClaim } from "./claims";
import { batchInputSchema, commitInputSchema, commitStatement, listStatements, previewStatement, stageInputSchema, stageStatement, statementDetail } from "./statements";
import { defaultStorage } from "../../kernel/storage";
import { reverseInputSchema, reversePaymentEvent } from "./reverse";

const idInput = z.object({ paymentEventId: z.uuid() });
const provider = z.enum(PAYMENT_PROVIDERS);
/** Reconciliation is an organization-wide finance view: a member limited by area or route sees none of it. */
function wholeOrganization(viewer: { scope: { kind: string } }) {
  if (viewer.scope.kind !== "all") throw new TRPCError({ code: "FORBIDDEN", message: "Reconciliation needs access to the whole organization" });
}

const reason = z.string().trim().max(500).default("");

/** P-11: provider credentials. Procedures return masks only; the callback token is returned once, when it is created or rotated. */
const credentialsRouter = router({
  list: p.configure.query(({ ctx }) => listCredentials(ctx.tx)),
  history: p.configure.input(z.object({ provider })).query(({ ctx, input }) => credentialHistory(ctx.tx, input.provider)),
  set: p.configure
    .input(z.object({ provider, credentials: z.unknown(), expectedVersion: z.number().int().min(0), reason }))
    .mutation(({ ctx, input }) => setCredentials(procedureEnv(ctx), input.provider, input.credentials, input.reason, input.expectedVersion)),
  setEnabled: p.configure
    .input(z.object({ provider, enabled: z.boolean(), reason }))
    .mutation(({ ctx, input }) => setEnabled(procedureEnv(ctx), input.provider, input.enabled, input.reason)),
  rotateCallbackSecret: p.configure
    .input(z.object({ provider, reason }))
    .mutation(({ ctx, input }) => rotateCallbackSecret(procedureEnv(ctx), input.provider, input.reason)),
});

/**
 * The Payments router (P-02, P-03, P-05), mounted at `payments`: the queue of every payment in
 * every state, a payment's detail with its transition history and staff-only candidates,
 * counts per state, posting again, and reversal.
 */
export const paymentsRouter = router({
  credentials: credentialsRouter,
  /** Starts an M-Pesa STK push; the payment is recorded as pending and the callback completes it. */
  initiateStk: p.receipt.input(stkInputSchema).mutation(({ ctx, input }) => initiateStkPush(procedureEnv(ctx), input)),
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
  /** Daily three-way reconciliation (P-08): provider, Flowless and ledger. */
  reconciliation: router({
    /** Runs a day now (default yesterday); safe to repeat, adds a run. Staff who may reverse payments. */
    run: p.reverse.input(z.object({ day: dayInput.optional() }).default({})).mutation(async ({ ctx, input }) => {
      wholeOrganization(ctx.viewer);
      const timeZone = (await readSetting(ctx.tx, regionalSetting)).value.timeZone;
      return reconcileDay(procedureEnv(ctx), { day: input.day ?? todayIn(timeZone, new Date(Date.now() - 86_400_000)), trigger: "manual" });
    }),
    runs: p.read.input(runsInput.default({ limit: 50 })).query(({ ctx, input }) => (wholeOrganization(ctx.viewer), listRuns(ctx.tx, input))),
    get: p.read.input(runDetailInput).query(({ ctx, input }) => (wholeOrganization(ctx.viewer), runDetail(ctx.tx, input))),
    summary: p.read.input(summaryInput.default({})).query(async ({ ctx, input }) => {
      wholeOrganization(ctx.viewer);
      const timeZone = (await readSetting(ctx.tx, regionalSetting)).value.timeZone;
      return dailySummary(ctx.tx, input, todayIn(timeZone));
    }),
    /** Accepts a discrepancy with a reason (audited). */
    accept: p.reverse.input(acceptInput).mutation(({ ctx, input }) => (wholeOrganization(ctx.viewer), acceptDiscrepancy(procedureEnv(ctx), input))),
  }),
  /** P-07: claims by transaction code. Staff record one for a caller, list them, and confirm or reject with a reason. */
  claims: router({
    list: p.read.input(listClaimsSchema.default({ status: "open", limit: 50 })).query(({ ctx, input }) => listClaims(ctx.tx, ctx.viewer, input)),
    record: p.receipt.input(claimInputSchema).mutation(({ ctx, input }) => claimPayment(procedureEnv(ctx), input)),
    confirm: p.allocate.input(decideClaimSchema).mutation(({ ctx, input }) => confirmClaim(procedureEnv(ctx), ctx.viewer, input)),
    reject: p.allocate.input(decideClaimSchema).mutation(({ ctx, input }) => rejectClaim(procedureEnv(ctx), input)),
  }),
  /** P-01, P-07: bank statement import. Upload the CSV as a `payment_statement` file whose id is the batch id, then stage, preview (dry run) and commit. */
  statements: router({
    list: p.read.query(({ ctx }) => listStatements(ctx.tx, ctx.viewer.scope)),
    get: p.read.input(batchInputSchema).query(({ ctx, input }) => statementDetail(ctx.tx, ctx.viewer.scope, input.batchId)),
    stage: p.reverse.input(stageInputSchema).mutation(({ ctx, input }) => stageStatement(procedureEnv(ctx), ctx.storage ?? defaultStorage(), ctx.viewer.scope, input)),
    preview: p.reverse.input(batchInputSchema).query(({ ctx, input }) => previewStatement(ctx.tx, ctx.viewer.scope, input.batchId)),
    commit: p.reverse.input(commitInputSchema).mutation(({ ctx, input }) => commitStatement(procedureEnv(ctx), ctx.viewer.scope, input)),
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
