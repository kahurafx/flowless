import type { Transaction } from "@flowless/db";
import { fallbackQueue, message, walletLedger } from "@flowless/db/schema/communications";
import { MESSAGE_CHANNELS, MESSAGE_STATES } from "@flowless/shared-types";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

/** The module's row finders and DTOs (docs/build-plan.md, Code layout). */

export const listMessagesInput = z.object({
  statuses: z.array(z.enum(MESSAGE_STATES)).optional(),
  channels: z.array(z.enum(MESSAGE_CHANNELS)).optional(),
  campaignId: z.uuid().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

/** Newest first. The rendered body is omitted from lists. */
export async function listMessages(tx: Transaction, input: z.infer<typeof listMessagesInput>) {
  return tx
    .select({
      id: message.id,
      channel: message.channel,
      purpose: message.purpose,
      subjectType: message.subjectType,
      subjectRef: message.subjectRef,
      campaignId: message.campaignId,
      accountId: message.accountId,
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
        input.campaignId ? eq(message.campaignId, input.campaignId) : undefined,
      ),
    )
    .orderBy(desc(message.createdAt), desc(message.id))
    .limit(input.limit);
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

/** N-04: open fallback entries, oldest first. */
export async function listFallback(tx: Transaction, limit: number) {
  return tx
    .select({
      id: fallbackQueue.id,
      subjectType: fallbackQueue.subjectType,
      subjectRef: fallbackQueue.subjectRef,
      purpose: fallbackQueue.purpose,
      accountId: fallbackQueue.accountId,
      reason: fallbackQueue.reason,
      route: fallbackQueue.route,
      detail: fallbackQueue.detail,
      createdAt: fallbackQueue.createdAt,
    })
    .from(fallbackQueue)
    .where(isNull(fallbackQueue.resolvedAt))
    .orderBy(fallbackQueue.createdAt, fallbackQueue.id)
    .limit(limit);
}
