import type { Transaction } from "@flowless/db";
import { message, optOut, providerReceipt, walletLedger } from "@flowless/db/schema/communications";
import type { ReceiptOutcome } from "@flowless/shared-types";
import { and, eq, isNull, sql } from "drizzle-orm";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { activeProvider, loadCredentials } from "./credentials";
import { adapterFor, getHttp } from "./providers";
import { retryDelayMinutes, type DeliverySetting } from "./settings";
import { dueReminderFee } from "./fees";
import { raiseStaffSms, resolveStaffSms, STAFF_RECIPIENT } from "./staff";
import { checkLowBalance } from "./wallet";
import { failMessage, moveMessage, patchMessage, queueFallback, type MessageRow } from "./store";

/*
 * Submitting and following one message (N-01 to N-03, N-05). Every function runs inside the
 * organization's transaction, one message per transaction, and is safe to run again: it
 * locks the row, checks the state, and does nothing when the message has moved on.
 *
 * Known limit: the provider call happens inside the transaction. If the process dies after the
 * provider accepted and before the commit, the next run sends again (providers offer no
 * idempotency key for SMS). Rare, and visible as two messages to one number.
 */

export const holdKey = (kind: "provider" | "wallet") => `communications.hold:${kind}`;

export type DeliverOutcome = "submitted" | "retrying" | "failed" | "held" | "skipped" | "opted_out";

async function lockMessage(tx: Transaction, messageId: string): Promise<MessageRow | undefined> {
  const rows = await tx.execute<{ id: string }>(sql`select id from communications.message where id = ${messageId} for update`);
  if (rows.length === 0) return undefined;
  const [row] = await tx.select().from(message).where(eq(message.id, messageId));
  return row;
}

async function walletBalanceIn(tx: Transaction, currency: string): Promise<bigint> {
  const [row] = await tx.select({ balance: sql<string>`coalesce(sum(${walletLedger.amount}), 0)::text` }).from(walletLedger).where(eq(walletLedger.currency, currency));
  return BigInt(row?.balance ?? "0");
}

async function hold(tx: Transaction, organizationId: string, row: MessageRow, kind: "provider" | "wallet", setting: DeliverySetting, now: Date, why: string): Promise<DeliverOutcome> {
  await patchMessage(tx, row, { lastError: why, nextAttemptAt: new Date(now.getTime() + setting.holdMinutes * 60_000) });
  await raiseException(tx, organizationId, {
    type: "UNDELIVERED_MESSAGE",
    source: "communications",
    title: kind === "wallet" ? "Messages are held: the SMS wallet cannot cover them" : "Messages are held: no SMS provider is set up",
    detail: `${why}. Held messages are sent when this is fixed; nothing has been dropped.`,
    subject: { kind: "message", ref: row.id },
    dedupeKey: holdKey(kind),
  });
  return "held";
}

/** Sends one queued message that is due. */
export async function deliverOne(tx: Transaction, organizationId: string, messageId: string, setting: DeliverySetting, now: Date): Promise<DeliverOutcome> {
  const row = await lockMessage(tx, messageId);
  if (!row || row.status !== "queued" || (row.nextAttemptAt && row.nextAttemptAt > now)) return "skipped";

  // The recipient may have opted out since the message was queued.
  const [out] = await tx.select({ id: optOut.id }).from(optOut).where(and(eq(optOut.channel, row.channel), eq(optOut.address, row.recipient), isNull(optOut.liftedAt)));
  if (out) {
    await moveMessage(tx, organizationId, row, "failed", { lastError: "Recipient opted out", nextAttemptAt: null });
    const detail = "Opted out after the message was queued";
    if (row.recipientUserId) await raiseStaffSms(tx, organizationId, row.recipientUserId, "opted_out", detail);
    else await queueFallback(tx, organizationId, { subjectType: row.subjectType, subjectRef: row.subjectRef, purpose: row.purpose, accountId: row.accountId, messageId: row.id, reason: "opted_out", route: "portal", detail });
    return "opted_out";
  }

  const provider = await activeProvider(tx, organizationId);
  const adapter = provider ? adapterFor(provider.provider) : undefined;
  if (!provider || !adapter) return hold(tx, organizationId, row, "provider", setting, now, "No SMS provider is enabled for this organization");

  const estimate = adapter.estimate(provider.credentials);
  if (estimate.amount > 0n && (await walletBalanceIn(tx, estimate.currency)) < estimate.amount) {
    return hold(tx, organizationId, row, "wallet", setting, now, `The SMS wallet has less than one message costs (${estimate.currency})`);
  }

  const attempts = row.attempts + 1;
  let result;
  try {
    result = await adapter.send(getHttp(), provider.credentials, { to: row.recipient, body: row.body, messageId: row.id, now });
  } catch (error) {
    result = { kind: "rejected" as const, retryable: true, reason: error instanceof Error ? error.message : String(error), detail: {} };
  }

  if (result.kind === "rejected") {
    if (!result.retryable || attempts >= setting.maxAttempts) {
      await failMessage(tx, organizationId, row, `${result.reason} (attempt ${attempts})`, { attempts, provider: provider.provider });
      return "failed";
    }
    await patchMessage(tx, row, { attempts, provider: provider.provider, lastError: result.reason.slice(0, 500), nextAttemptAt: new Date(now.getTime() + retryDelayMinutes(setting, attempts) * 60_000) });
    return "retrying";
  }

  const currency = result.currency ?? estimate.currency;
  const cost = result.cost ?? estimate.amount;
  const submitted = await moveMessage(tx, organizationId, row, "submitted", {
    attempts,
    provider: provider.provider,
    providerReference: result.providerReference,
    cost,
    currency,
    lastError: null,
    nextAttemptAt: null,
    submittedAt: now,
  });
  if (!submitted) return "skipped";
  await tx.insert(providerReceipt).values({
    organizationId,
    messageId: row.id,
    provider: provider.provider,
    providerReference: result.providerReference,
    outcome: "accepted",
    detail: "Accepted by the provider",
    payload: result.detail,
    dedupeKey: `submit:${attempts}:${result.providerReference}`,
  }).onConflictDoNothing();
  // N-05: the wallet is debited on acceptance, at the provider's cost. Append-only; charged once per message.
  if (cost > 0n) {
    await tx
      .insert(walletLedger)
      .values({ organizationId, kind: "charge", amount: -cost, currency, messageId: row.id, note: `SMS to ${row.recipientUserId ? STAFF_RECIPIENT : row.recipient}` })
      .onConflictDoNothing();
  }
  await dueReminderFee(tx, organizationId, submitted, "on_submit");
  await checkLowBalance(tx, organizationId);
  await resolveByDedupeKey(tx, holdKey("provider"), "A message was sent");
  await resolveByDedupeKey(tx, holdKey("wallet"), "A message was sent");
  if (row.recipientUserId) await resolveStaffSms(tx, row.recipientUserId, "submitted");
  return "submitted";
}

/** Applies one delivery report to its message (N-02): stores it (once) and moves the state. Returns whether the state moved. */
export async function applyReceipt(
  tx: Transaction,
  organizationId: string,
  input: { provider: string; providerReference: string; outcome: ReceiptOutcome; detail: string; dedupeKey: string; payload: unknown },
): Promise<"moved" | "recorded" | "repeat"> {
  const [found] = await tx.select({ id: message.id }).from(message).where(and(eq(message.provider, input.provider), eq(message.providerReference, input.providerReference)));
  if (!found) throw new Error(`No message was submitted under reference ${input.providerReference}`);
  const row = (await lockMessage(tx, found.id))!;
  const [stored] = await tx
    .insert(providerReceipt)
    .values({ organizationId, messageId: row.id, provider: input.provider, providerReference: input.providerReference, outcome: input.outcome, detail: input.detail, payload: input.payload ?? {}, dedupeKey: input.dedupeKey })
    .onConflictDoNothing()
    .returning({ id: providerReceipt.id });
  if (!stored) return "repeat";
  if (row.status !== "submitted") return "recorded";
  if (input.outcome === "delivered") {
    const delivered = await moveMessage(tx, organizationId, row, "delivered", { deliveredAt: new Date(), lastError: null });
    if (delivered) await dueReminderFee(tx, organizationId, delivered, "confirmed_delivery");
    if (delivered?.recipientUserId) await resolveStaffSms(tx, delivered.recipientUserId, "delivered");
    return "moved";
  }
  if (input.outcome === "failed") {
    await failMessage(tx, organizationId, row, input.detail || "The provider reported a delivery failure");
    return "moved";
  }
  return "recorded";
}

export type PollOutcome = "delivered" | "failed" | "pending" | "gave_up" | "skipped";

/** The backstop for a delivery report that never came (N-02, N-03): ask the provider if it can be asked, else fail it visibly after the wait. */
export async function pollOne(tx: Transaction, organizationId: string, messageId: string, setting: DeliverySetting, now: Date): Promise<PollOutcome> {
  const row = await lockMessage(tx, messageId);
  if (!row || row.status !== "submitted" || !row.submittedAt || !row.provider || !row.providerReference) return "skipped";
  const age = now.getTime() - row.submittedAt.getTime();
  if (age < setting.pollAfterMinutes * 60_000) return "skipped";
  const adapter = adapterFor(row.provider);
  const provider = adapter ? await loadCredentials(tx, organizationId, adapter.provider) : null;
  if (adapter?.queryStatus && provider) {
    const status = await adapter.queryStatus(getHttp(), provider.credentials, row.providerReference, now);
    if (status.state !== "pending") {
      const outcome = await applyReceipt(tx, organizationId, {
        provider: row.provider,
        providerReference: row.providerReference,
        outcome: status.state,
        detail: status.reason,
        dedupeKey: `poll:${row.providerReference}:${status.state}`,
        payload: { polled: status },
      });
      return outcome === "moved" ? status.state : "skipped";
    }
  }
  if (age >= setting.giveUpAfterHours * 3_600_000) {
    await failMessage(tx, organizationId, row, `No delivery report after ${setting.giveUpAfterHours} hours`);
    return "gave_up";
  }
  return "pending";
}
