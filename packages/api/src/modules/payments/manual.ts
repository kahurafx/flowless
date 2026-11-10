import { paymentEvent } from "@flowless/db/schema/payments";
import { MANUAL_RECEIPT_CHANNELS } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { UserActionEnv } from "../../kernel/action-env";
import { defineApproval, defineApprovalConsumer, type RequestApproval } from "../../kernel/approval-store";
import { systemEnv } from "../../kernel/action-env";
import { ingestPayment, type IngestResult } from "./ingest";
import { receiptOf } from "./receipts";
import { reversePaymentEvent } from "./reverse";
import { latestTransition, eventById } from "./store";

/*
 * Manual receipts and receipt cancellation (P-09). A cashier records cash, a cheque or a bulk
 * payment with its channel and a reference (cheque number, bank slip, the cashier's receipt
 * book number); it goes through `ingestPayment` like every payment, so it is matched, posted and
 * receipted the same way. A client-minted `id` makes a retry safe.
 *
 * Both are approvals (K-05), configured per organization in the config store:
 *  - `payments.manual_receipt`: the default policy has one level (`payments:reverse`, accountant
 *    and above) that applies from 10,000,000 minor units (KES 100,000) up. Below the threshold
 *    no level applies and the receipt is recorded at once; the organization moves the
 *    threshold, adds levels or sets it to 0 in `approvals.payments.manual_receipt`.
 *  - `payments.receipt_cancellation`: always one level, `payments:reverse`. The payment is
 *    reversed (Billing's mirror entry) by the outcome consumer only after approval.
 */

export const MANUAL_RECEIPT_KIND = "payments.manual_receipt";
export const RECEIPT_CANCELLATION_KIND = "payments.receipt_cancellation";

export const manualReceiptApproval = defineApproval({
  key: MANUAL_RECEIPT_KIND,
  module: "payments",
  label: "Large manual receipt",
  description: "Approval to record a manual (cash, cheque or bulk) receipt at or above the threshold.",
  reasonCodes: [],
  policy: { levels: [{ label: "Accountant", permission: "payments:reverse", minAmount: "10000000" }], slaHours: 24 },
});

export const receiptCancellationApproval = defineApproval({
  key: RECEIPT_CANCELLATION_KIND,
  module: "payments",
  label: "Receipt cancellation",
  description: "Approval to cancel a receipt, which reverses the payment it posted.",
  reasonCodes: [
    { code: "WRONG_ACCOUNT", label: "Posted to the wrong account" },
    { code: "WRONG_AMOUNT", label: "Wrong amount" },
    { code: "BOUNCED", label: "Cheque bounced or payment failed" },
    { code: "DUPLICATE", label: "Recorded twice" },
    { code: "OTHER", label: "Other (explain in the note)" },
  ],
  policy: { levels: [{ label: "Accountant", permission: "payments:reverse" }], slaHours: 24 },
});

export const manualReceiptInputSchema = z.object({
  /** Client-minted; retrying with it never records twice. */
  id: z.uuid(),
  channel: z.enum(MANUAL_RECEIPT_CHANNELS),
  reference: z.string().trim().min(1, "A reference is required").max(200),
  amount: z.bigint().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  accountNumber: z.string().trim().min(1).max(100),
  payerName: z.string().trim().max(200).optional(),
  payerPhone: z.string().trim().max(40).optional(),
  note: z.string().trim().max(500).optional(),
  receivedAt: z.date().optional(),
});
export type ManualReceiptInput = z.infer<typeof manualReceiptInputSchema>;

type Ask = (def: typeof manualReceiptApproval, input: Omit<RequestApproval, "requestedByUserId">) => Promise<{ id: string; status: string }>;

export type ManualReceiptOutcome =
  | { status: "recorded"; replayed: boolean; result: IngestResult | null; eventId: string }
  | { status: "pending_approval"; approvalId: string };

function ingestOf(input: ManualReceiptInput, requestedBy: string | null, approvalId: string | null) {
  return {
    channel: input.channel,
    providerReference: input.reference,
    amount: input.amount,
    currency: input.currency,
    accountReference: input.accountNumber,
    payerName: input.payerName ?? null,
    payerPhone: input.payerPhone ?? null,
    payload: { manual: { idempotencyId: input.id, recordedByUserId: requestedBy, note: input.note ?? "", approvalId } },
    ...(input.receivedAt ? { occurredAt: input.receivedAt } : {}),
  };
}

async function existingOriginal(env: { tx: UserActionEnv["tx"] }, input: Pick<ManualReceiptInput, "channel" | "reference">) {
  const [row] = await env.tx
    .select()
    .from(paymentEvent)
    .where(and(eq(paymentEvent.channel, input.channel), eq(paymentEvent.providerReference, input.reference), isNull(paymentEvent.duplicateOfEventId)));
  return row;
}

/** Records a manual receipt, or asks for approval when the organization's policy requires it. */
export async function recordManualReceipt(env: UserActionEnv, rawInput: z.input<typeof manualReceiptInputSchema>, ask: Ask): Promise<ManualReceiptOutcome> {
  const input = manualReceiptInputSchema.parse(rawInput);
  const existing = await existingOriginal(env, input);
  if (existing) {
    const manual = (existing.payload as { manual?: { idempotencyId?: string } } | null)?.manual;
    if (manual?.idempotencyId === input.id) return { status: "recorded", replayed: true, result: null, eventId: existing.id };
    throw new TRPCError({ code: "CONFLICT", message: `A ${input.channel} payment with reference ${input.reference} is already recorded` });
  }
  const request = await ask(manualReceiptApproval, {
    subjectRef: `receipt:${input.id}`,
    title: `Manual ${input.channel} receipt ${input.reference}`,
    amount: input.amount,
    note: input.note ?? "",
    payload: { ...input, amount: input.amount.toString(), receivedAt: input.receivedAt?.toISOString() ?? null, requestedByUserId: env.actor.userId },
  });
  if (request.status !== "approved") return { status: "pending_approval", approvalId: request.id };
  const result = await ingestPayment(env, ingestOf(input, env.actor.userId, request.id));
  await env.audit({ action: "payments.manual_receipt", subjectType: "payment", subjectId: result.eventId, after: { channel: input.channel, reference: input.reference, amount: input.amount.toString(), approvalId: request.id } });
  return { status: "recorded", replayed: false, result, eventId: result.eventId };
}

const storedReceipt = manualReceiptInputSchema.omit({ amount: true, receivedAt: true }).extend({
  amount: z.string().regex(/^\d+$/),
  receivedAt: z.iso.datetime().nullable().optional(),
  requestedByUserId: z.uuid().nullable().optional(),
});

/** A large receipt approved later is recorded here, once (a receipt already recorded under its reference is left alone). */
export const recordApprovedReceipt = defineApprovalConsumer(manualReceiptApproval, "payments.record_approved_receipt", async (ctx, decided) => {
  if (decided.outcome !== "approved") return;
  const stored = storedReceipt.parse(decided.payload);
  const input: ManualReceiptInput = { ...stored, amount: BigInt(stored.amount), receivedAt: stored.receivedAt ? new Date(stored.receivedAt) : undefined };
  const env = systemEnv(ctx.tx, ctx.organizationId);
  if (await existingOriginal(ctx, input)) return;
  const result = await ingestPayment(env, ingestOf(input, stored.requestedByUserId ?? null, decided.requestId));
  await env.audit({ action: "payments.manual_receipt", subjectType: "payment", subjectId: result.eventId, after: { channel: input.channel, reference: input.reference, amount: stored.amount, approvalId: decided.requestId } });
});

export const cancelInputSchema = z.object({
  paymentEventId: z.uuid(),
  reasonCode: z.string().refine((c) => receiptCancellationApproval.reasonCodes.some((r) => r.code === c), "Choose a reason"),
  note: z.string().trim().min(1, "Say why").max(500),
});

type AskCancel = (def: typeof receiptCancellationApproval, input: Omit<RequestApproval, "requestedByUserId">) => Promise<{ id: string; status: string }>;

/** Asks to cancel a receipt (the payment must have been posted and receipted, and not already reversed). The reversal waits for the approval. */
export async function requestReceiptCancellation(env: UserActionEnv, input: z.infer<typeof cancelInputSchema>, ask: AskCancel): Promise<{ approvalId: string; status: string }> {
  const event = await eventById(env.tx, input.paymentEventId);
  if (!event) throw new TRPCError({ code: "NOT_FOUND", message: "Payment not found" });
  const last = await latestTransition(env.tx, event.id);
  if (last?.toState !== "allocated" && last?.toState !== "reconciled") throw new TRPCError({ code: "CONFLICT", message: `Only a posted payment has a receipt to cancel; this one is ${last?.toState ?? "new"}` });
  const receipt = await receiptOf(env.tx, event.id);
  if (!receipt) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This payment has no receipt yet" });
  const request = await ask(receiptCancellationApproval, {
    subjectRef: `cancel:${event.id}`,
    title: `Cancel receipt ${receipt.number}`,
    amount: event.amount,
    reasonCode: input.reasonCode,
    note: input.note,
    payload: { paymentEventId: event.id, receiptNumber: receipt.number, reasonCode: input.reasonCode, note: input.note },
  });
  return { approvalId: request.id, status: request.status };
}

/** Reverses the payment of an approved cancellation (Billing's mirror entry); a repeat replays. */
export const cancelApprovedReceipt = defineApprovalConsumer(receiptCancellationApproval, "payments.cancel_approved_receipt", async (ctx, decided) => {
  if (decided.outcome !== "approved") return;
  const { paymentEventId, note, reasonCode } = z.object({ paymentEventId: z.uuid(), note: z.string(), reasonCode: z.string() }).parse(decided.payload);
  const env = systemEnv(ctx.tx, ctx.organizationId);
  await reversePaymentEvent(env, { paymentEventId, reason: `Receipt cancelled (${reasonCode}): ${note}` });
});
