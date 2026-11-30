import { enqueueEvent, type Transaction } from "@flowless/db";
import { fallbackQueue, message } from "@flowless/db/schema/communications";
import { canMoveMessage, type FallbackReason, type FallbackRoute, type MessagePurpose, type MessageState } from "@flowless/shared-types";
import { and, eq } from "drizzle-orm";
import { raiseException } from "../../kernel/exception-store";
import { messageFallbackQueued, messageStateChanged } from "./events";
import { raiseStaffSms, redactNumber } from "./staff";

/** Writes shared by the consumer, the delivery job and the receipt job: the state machine's one door, the fallback queue and the failure exception. */

export type MessageRow = typeof message.$inferSelect;

type DeliveryPatch = Partial<Pick<typeof message.$inferInsert, "attempts" | "nextAttemptAt" | "provider" | "providerReference" | "cost" | "currency" | "lastError" | "submittedAt" | "deliveredAt">>;

export async function publishStateChange(tx: Transaction, organizationId: string, row: MessageRow, fromState: MessageState | null) {
  await enqueueEvent(tx, {
    organizationId,
    type: messageStateChanged.type,
    version: messageStateChanged.version,
    payload: messageStateChanged.schema.parse({
      messageId: row.id,
      channel: row.channel,
      purpose: row.purpose,
      subjectType: row.subjectType,
      subjectRef: row.subjectRef,
      fromState,
      toState: row.status,
      attempts: row.attempts,
      cost: row.cost === null ? null : row.cost.toString(),
    }),
  });
}

/**
 * Moves a message to `to` (N-01) through the C1 guard, with the delivery columns that go with
 * the move, and publishes `communications.message_state_changed`. Returns null when the message
 * is no longer in `from` (someone else moved it), so a repeat does nothing.
 */
export async function moveMessage(tx: Transaction, organizationId: string, row: MessageRow, to: MessageState, patch: DeliveryPatch = {}): Promise<MessageRow | null> {
  if (!canMoveMessage(row.status, to)) throw new Error(`A ${row.status} message cannot become ${to}`);
  const [updated] = await tx
    .update(message)
    .set({ ...patch, status: to, updatedAt: new Date() })
    .where(and(eq(message.id, row.id), eq(message.status, row.status)))
    .returning();
  if (!updated) return null;
  await publishStateChange(tx, organizationId, updated, row.status);
  return updated;
}

/** Changes delivery columns without a state move (attempt counts, a hold, a retry time). */
export async function patchMessage(tx: Transaction, row: MessageRow, patch: DeliveryPatch): Promise<MessageRow> {
  const [updated] = await tx.update(message).set({ ...patch, updatedAt: new Date() }).where(eq(message.id, row.id)).returning();
  return updated!;
}

export interface FallbackInput {
  subjectType: string;
  subjectRef: string;
  purpose: MessagePurpose;
  accountId?: string | null;
  campaignId?: string | null;
  messageId?: string | null;
  reason: FallbackReason;
  route: FallbackRoute;
  detail?: string;
}

/** N-04: lists a subject that got no message, with the reason. One open entry per subject and purpose; true when this call created it. */
export async function queueFallback(tx: Transaction, organizationId: string, input: FallbackInput): Promise<boolean> {
  const [created] = await tx
    .insert(fallbackQueue)
    .values({
      organizationId,
      subjectType: input.subjectType,
      subjectRef: input.subjectRef,
      purpose: input.purpose,
      accountId: input.accountId ?? null,
      campaignId: input.campaignId ?? null,
      messageId: input.messageId ?? null,
      reason: input.reason,
      route: input.route,
      detail: input.detail ?? "",
    })
    .onConflictDoNothing()
    .returning({ id: fallbackQueue.id });
  if (!created) return false;
  await enqueueEvent(tx, {
    organizationId,
    type: messageFallbackQueued.type,
    version: messageFallbackQueued.version,
    payload: messageFallbackQueued.schema.parse({ fallbackId: created.id, subjectType: input.subjectType, subjectRef: input.subjectRef, purpose: input.purpose, reason: input.reason, route: input.route }),
  });
  return true;
}

export const failureKey = (messageId: string) => `communications.failed:${messageId}`;

/**
 * A message that will not be delivered (N-02, N-03, NF-24): `failed`, listed in the fallback
 * queue with the reason, and a visible exception with an age (owner assigned from the queue).
 * A staff message gets the member's exception instead and no fallback entry.
 */
export async function failMessage(tx: Transaction, organizationId: string, row: MessageRow, reason: string, patch: DeliveryPatch = {}): Promise<MessageRow | null> {
  const failed = await moveMessage(tx, organizationId, row, "failed", { ...patch, lastError: reason.slice(0, 500), nextAttemptAt: null });
  if (!failed) return null;
  if (row.recipientUserId) {
    await raiseStaffSms(tx, organizationId, row.recipientUserId, "delivery_failed", redactNumber(reason, row.recipient));
    return failed;
  }
  await queueFallback(tx, organizationId, {
    subjectType: row.subjectType,
    subjectRef: row.subjectRef,
    purpose: row.purpose,
    accountId: row.accountId,
    campaignId: row.campaignId,
    messageId: row.id,
    reason: "delivery_failed",
    route: "print",
    detail: reason.slice(0, 500),
  });
  await raiseException(tx, organizationId, {
    type: "UNDELIVERED_MESSAGE",
    source: "communications",
    title: `A ${row.purpose.replace(/_/g, " ")} message to ${row.recipient} was not delivered`,
    detail: reason.slice(0, 500),
    subject: { kind: "message", ref: row.id },
    dedupeKey: failureKey(row.id),
  });
  return failed;
}
