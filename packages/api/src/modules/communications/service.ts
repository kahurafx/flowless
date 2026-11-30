import type { Transaction } from "@flowless/db";
import { message, providerReceipt, walletLedger } from "@flowless/db/schema/communications";
import { MESSAGE_CHANNELS, MESSAGE_PURPOSES, MESSAGE_STATES } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { redactNumber, STAFF_RECIPIENT } from "./staff";

/** The module's row finders and DTOs (docs/build-plan.md, Code layout). */

export const listMessagesInput = z.object({
  statuses: z.array(z.enum(MESSAGE_STATES)).optional(),
  channels: z.array(z.enum(MESSAGE_CHANNELS)).optional(),
  purposes: z.array(z.enum(MESSAGE_PURPOSES)).optional(),
  campaignId: z.uuid().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

/** A staff member's own number is not shown to whoever may read messages: only who it was for. */
function hideStaffNumber<R extends { recipientUserId: string | null; recipient: string; lastError: string | null }>(row: R): R {
  if (!row.recipientUserId) return row;
  return { ...row, recipient: STAFF_RECIPIENT, lastError: row.lastError && redactNumber(row.lastError, row.recipient) };
}

/** Newest first. The rendered body is omitted from lists. */
export async function listMessages(tx: Transaction, input: z.infer<typeof listMessagesInput>) {
  const rows = await tx
    .select({
      id: message.id,
      channel: message.channel,
      purpose: message.purpose,
      subjectType: message.subjectType,
      subjectRef: message.subjectRef,
      campaignId: message.campaignId,
      accountId: message.accountId,
      recipientUserId: message.recipientUserId,
      recipient: message.recipient,
      templateKey: message.templateKey,
      language: message.language,
      status: message.status,
      attempts: message.attempts,
      provider: message.provider,
      providerReference: message.providerReference,
      cost: message.cost,
      currency: message.currency,
      lastError: message.lastError,
      createdAt: message.createdAt,
      deliveredAt: message.deliveredAt,
    })
    .from(message)
    .where(
      and(
        input.statuses?.length ? inArray(message.status, input.statuses) : undefined,
        input.channels?.length ? inArray(message.channel, input.channels) : undefined,
        input.purposes?.length ? inArray(message.purpose, input.purposes) : undefined,
        input.campaignId ? eq(message.campaignId, input.campaignId) : undefined,
      ),
    )
    .orderBy(desc(message.createdAt), desc(message.id))
    .limit(input.limit);
  return rows.map(hideStaffNumber);
}

/** N-05: the wallet balance per currency, summed from the ledger on every read (never stored). */
export async function walletBalance(tx: Transaction): Promise<{ currency: string; balance: bigint }[]> {
  const rows = await tx
    .select({ currency: walletLedger.currency, balance: sql<string>`coalesce(sum(${walletLedger.amount}), 0)::text` })
    .from(walletLedger)
    .groupBy(walletLedger.currency)
    .orderBy(walletLedger.currency);
  return rows.map((r) => ({ currency: r.currency, balance: BigInt(r.balance) }));
}

/** One message with its rendered body and every provider receipt, oldest first (N-01). */
export async function getMessage(tx: Transaction, messageId: string) {
  const [row] = await tx.select().from(message).where(eq(message.id, messageId));
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Message not found" });
  const receipts = await tx
    .select({ id: providerReceipt.id, provider: providerReceipt.provider, providerReference: providerReceipt.providerReference, outcome: providerReceipt.outcome, detail: providerReceipt.detail, receivedAt: providerReceipt.receivedAt })
    .from(providerReceipt)
    .where(eq(providerReceipt.messageId, messageId))
    .orderBy(providerReceipt.receivedAt, providerReceipt.id);
  return {
    message: hideStaffNumber(row),
    receipts: row.recipientUserId ? receipts.map((r) => ({ ...r, detail: r.detail && redactNumber(r.detail, row.recipient) })) : receipts,
  };
}
