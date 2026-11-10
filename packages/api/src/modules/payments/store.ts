import type { Transaction } from "@flowless/db";
import { paymentEvent, paymentTransition } from "@flowless/db/schema/payments";
import { canMovePayment, type PaymentState } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { desc, eq, sql } from "drizzle-orm";
import type { ActionEnv } from "../../kernel/action-env";
import { paymentStateChanged } from "./events";

/*
 * The state log (P-05). A payment's state is its newest `payment_transition`; this file is
 * the only code that appends one. The pure move table is in shared-types, the database
 * trigger repeats it, and `step` makes two writers for one payment collide instead of fork.
 */

export type EventRow = typeof paymentEvent.$inferSelect;
export type TransitionRow = typeof paymentTransition.$inferSelect;

/** Work on one payment (or one reference) takes turns. */
export async function lockPayment(tx: Transaction, key: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`payments:${key}`}, 0))`);
}

export async function latestTransition(tx: Transaction, eventId: string): Promise<TransitionRow | undefined> {
  const [row] = await tx.select().from(paymentTransition).where(eq(paymentTransition.paymentEventId, eventId)).orderBy(desc(paymentTransition.step)).limit(1);
  return row;
}

export async function eventById(tx: Transaction, eventId: string): Promise<EventRow | undefined> {
  const [row] = await tx.select().from(paymentEvent).where(eq(paymentEvent.id, eventId));
  return row;
}

export async function transitionsOf(tx: Transaction, eventId: string): Promise<TransitionRow[]> {
  return tx.select().from(paymentTransition).where(eq(paymentTransition.paymentEventId, eventId)).orderBy(paymentTransition.step);
}

export interface MoveOptions {
  accountId?: string | undefined;
  transactionId?: string | undefined;
  reason?: string | undefined;
  detail?: Record<string, unknown> | undefined;
}

/**
 * Append the next transition of a payment, audit it and publish it. Refuses a move the table
 * does not allow (CONFLICT, naming both states). `accountId` and `transactionId` carry forward.
 */
export async function moveTo(env: ActionEnv, event: EventRow, to: PaymentState, options: MoveOptions = {}): Promise<TransitionRow> {
  const { tx } = env;
  await lockPayment(tx, event.id);
  const last = await latestTransition(tx, event.id);
  const from = last?.toState ?? null;
  if (!canMovePayment(from, to)) {
    throw new TRPCError({ code: "CONFLICT", message: from ? `A ${from} payment cannot become ${to}` : `A payment cannot start as ${to}` });
  }
  const accountId = options.accountId ?? last?.accountId ?? null;
  const transactionId = options.transactionId ?? last?.transactionId ?? null;
  const reason = options.reason ?? "";
  const [row] = await tx
    .insert(paymentTransition)
    .values({
      organizationId: env.organizationId,
      paymentEventId: event.id,
      step: (last?.step ?? 0) + 1,
      fromState: from,
      toState: to,
      accountId,
      transactionId,
      reason,
      detail: options.detail ?? {},
      actorUserId: env.actor.userId,
      source: env.source,
    })
    .returning();
  await env.audit({ action: `payments.${to}`, subjectType: "payment", subjectId: event.id, before: from ? { state: from } : null, after: { state: to, accountId, transactionId, reason } });
  await env.publish(paymentStateChanged, {
    paymentEventId: event.id,
    channel: event.channel,
    providerReference: event.providerReference,
    amount: event.amount.toString(),
    currency: event.currency,
    fromState: from,
    toState: to,
    accountId,
    transactionId,
    reason,
  });
  return row!;
}
