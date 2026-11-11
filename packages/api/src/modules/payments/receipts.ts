import { paymentReceipt } from "@flowless/db/schema/payments";
import { formatInvoiceNumber, toDecimalString } from "@flowless/shared-types";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Transaction } from "@flowless/db";
import type { ActionEnv } from "../../kernel/action-env";
import { defineSetting, readSetting } from "../../kernel/config-store";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { notify } from "../../kernel/notification-store";
import { receiptIssued } from "./events";
import type { EventRow } from "./store";

/*
 * Receipts (P-10). Every payment that is posted gets one receipt, numbered per organization.
 * The number is taken with one statement on a counter row (as Tariffs does for invoice
 * numbers): concurrent payments take turns, the number is never MAX+1, and a number taken in a
 * transaction that rolls back is given back, so numbers are unique and, in practice, gapless.
 * The receipt row is append-only. A cancelled receipt is a reversed payment: the receipt stays
 * as the record and the payment's state says it was cancelled.
 */

export const receiptSettingSchema = z.object({
  prefix: z.string().trim().max(10).default("RCT-"),
  width: z.number().int().min(1).max(12).default(6),
  start: z.number().int().min(1).max(1_000_000_000).default(1),
});
export type ReceiptSetting = z.infer<typeof receiptSettingSchema>;

/** `payments.receipts`: how this organization numbers its receipts (K-10). Raising `start` skips ahead; numbers never go back. */
export const receiptSetting = defineSetting<ReceiptSetting>({
  key: "payments.receipts",
  module: "payments",
  label: "Receipt numbering",
  description: "Prefix, width and first number of receipt numbers.",
  schema: receiptSettingSchema,
  default: { prefix: "RCT-", width: 6, start: 1 },
});

/** Takes the next receipt number. Inside the caller's transaction; its row lock is held until that ends. */
export async function allocateReceiptNumber(tx: Transaction, organizationId: string): Promise<{ number: string; sequence: number }> {
  const { prefix, width, start } = (await readSetting(tx, receiptSetting)).value;
  const rows = await tx.execute<{ allocated: string }>(sql`
    insert into payments.receipt_counter as c (organization_id, next_value)
    values (${organizationId}, ${start + 1})
    on conflict (organization_id) do update set next_value = greatest(c.next_value, ${start}::bigint) + 1
    returning next_value - 1 as allocated`);
  const sequence = Number(rows[0]!.allocated);
  return { number: formatInvoiceNumber({ prefix, width }, sequence), sequence };
}

export const receiptFailureKey = (eventId: string) => `payments.receipt:${eventId}`;

export interface IssuedReceipt {
  id: string;
  number: string;
  replayed: boolean;
}

/**
 * Issues the receipt of a posted payment, once (a second call returns the first), and asks the
 * kernel to notify the payer (K-07): by SMS to the payer's phone when there is one and
 * Communications is licensed (otherwise the notification interface reports it skipped). Publishes
 * `payments.receipt_issued`. Runs in a savepoint: a failure never undoes the posting, it becomes an
 * exception with an age and the receipt can be issued again by `payments.retryPosting`.
 */
export async function issueReceipt(env: ActionEnv, event: EventRow, accountId: string): Promise<IssuedReceipt | null> {
  const { tx, organizationId } = env;
  try {
    return await tx.transaction(async (sp) => {
      const [existing] = await sp.select().from(paymentReceipt).where(eq(paymentReceipt.paymentEventId, event.id));
      if (existing) return { id: existing.id, number: existing.number, replayed: true };
      const { number, sequence } = await allocateReceiptNumber(sp, organizationId);
      const [row] = await sp
        .insert(paymentReceipt)
        .values({ organizationId, paymentEventId: event.id, number, sequence, accountId, amount: event.amount, currency: event.currency, issuedByUserId: env.actor.userId })
        .returning();
      const inner: ActionEnv = { ...env, tx: sp };
      await inner.audit({ action: "payments.receipt_issued", subjectType: "payment", subjectId: event.id, after: { number, amount: event.amount.toString(), currency: event.currency } });
      await inner.publish(receiptIssued, {
        paymentEventId: event.id,
        receiptId: row!.id,
        number,
        accountId,
        channel: event.channel,
        providerReference: event.providerReference,
        amount: event.amount.toString(),
        currency: event.currency,
      });
      if (event.payerPhone) {
        await notify(sp, organizationId, {
          to: { phone: event.payerPhone },
          channels: ["sms"],
          topic: "payments.receipt",
          template: "payments.receipt",
          title: `Receipt ${number}`,
          data: { number, amount: toDecimalString({ amountMinor: event.amount, currency: event.currency }), currency: event.currency, reference: event.providerReference },
          dedupeKey: `receipt:${event.id}`,
        });
      }
      return { id: row!.id, number, replayed: false };
    });
  } catch (error) {
    await raiseException(tx, organizationId, {
      type: "JOB_FAILURE",
      source: "payments",
      title: `Receipt for payment ${event.providerReference} could not be issued`,
      detail: error instanceof Error ? error.message : "Unknown error",
      subject: { kind: "payment", ref: event.providerReference },
      dedupeKey: receiptFailureKey(event.id),
    });
    return null;
  }
}

export async function clearReceiptFailure(tx: Transaction, eventId: string): Promise<void> {
  await resolveByDedupeKey(tx, receiptFailureKey(eventId), "The receipt was issued");
}

export async function receiptOf(tx: Transaction, eventId: string) {
  const [row] = await tx.select().from(paymentReceipt).where(eq(paymentReceipt.paymentEventId, eventId));
  return row ?? null;
}
