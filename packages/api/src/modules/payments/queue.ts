import type { Transaction } from "@flowless/db";
import { paymentEvent, paymentTransition } from "@flowless/db/schema/payments";
import { PAYMENT_CHANNELS, PAYMENT_STATES, type PaymentChannel, type PaymentState } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { accountCandidates, accountRefsById, visibleAccountIds, type AccountCandidate, type Viewer } from "../accounts";
import { openClaimCounts } from "./claims";
import { receiptOf } from "./receipts";
import { eventById, latestTransition, transitionsOf, type TransitionRow } from "./store";

/*
 * The one queue (P-05): every payment in every state, filterable, newest first. A payment's
 * state is the newest row of its transition log, joined here; nothing is stored on the event.
 * A viewer whose scope is limited (K-03) sees only payments matched to accounts they can see.
 */

export const queueInputSchema = z.object({
  states: z.array(z.enum(PAYMENT_STATES)).max(PAYMENT_STATES.length).optional(),
  channels: z.array(z.enum(PAYMENT_CHANNELS)).max(PAYMENT_CHANNELS.length).optional(),
  accountId: z.uuid().optional(),
  /** Part of a provider reference, account reference, phone or payer name. */
  search: z.string().trim().min(1).max(100).optional(),
  from: z.date().optional(),
  to: z.date().optional(),
  limit: z.number().int().min(1).max(200).default(50),
  /** The `cursor` of the previous page. */
  cursor: z.string().max(200).optional(),
});
export type QueueInput = z.input<typeof queueInputSchema>;

export interface QueueItem {
  id: string;
  channel: PaymentChannel;
  providerReference: string;
  amount: bigint;
  currency: string;
  accountReference: string | null;
  payerPhone: string | null;
  payerName: string | null;
  occurredAt: Date;
  recordedAt: Date;
  duplicateOfEventId: string | null;
  state: PaymentState;
  stateSince: Date;
  stateReason: string;
  accountId: string | null;
  accountNumber: string | null;
  customerName: string | null;
  transactionId: string | null;
  /** Open claims by transaction code waiting on this payment's reference (P-07). */
  openClaims: number;
}

const current = (t = paymentTransition) =>
  and(
    eq(t.organizationId, paymentEvent.organizationId),
    eq(t.paymentEventId, paymentEvent.id),
    sql`${t.step} = (select max(m.step) from payments.payment_transition m where m.organization_id = ${paymentEvent.organizationId} and m.payment_event_id = ${paymentEvent.id})`,
  );

const likeEscape = (s: string) => s.replace(/[\\%_]/g, "\\$&");

function filtersOf(input: z.infer<typeof queueInputSchema>, visible: string[] | null): SQL[] {
  const where: SQL[] = [];
  if (input.states?.length) where.push(inArray(paymentTransition.toState, input.states));
  if (input.channels?.length) where.push(inArray(paymentEvent.channel, input.channels));
  if (input.accountId) where.push(eq(paymentTransition.accountId, input.accountId));
  if (input.from) where.push(sql`${paymentEvent.occurredAt} >= ${input.from}`);
  if (input.to) where.push(sql`${paymentEvent.occurredAt} <= ${input.to}`);
  if (input.search) {
    const like = `%${likeEscape(input.search)}%`;
    where.push(or(ilike(paymentEvent.providerReference, like), ilike(paymentEvent.accountReference, like), ilike(paymentEvent.payerPhone, like), ilike(paymentEvent.payerName, like))!);
  }
  if (visible) where.push(visible.length > 0 ? inArray(paymentTransition.accountId, visible) : sql`false`);
  return where;
}

async function visibleFor(tx: Transaction, viewer: Viewer): Promise<string[] | null> {
  return viewer.scope.kind === "all" ? null : visibleAccountIds(tx, viewer);
}

function decodeCursor(cursor: string): { at: Date; id: string } {
  const [at, id] = cursor.split("|");
  const date = new Date(at ?? "");
  if (!id || Number.isNaN(date.getTime())) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid cursor" });
  return { at: date, id };
}

export async function listPayments(tx: Transaction, viewer: Viewer, rawInput: QueueInput): Promise<{ items: QueueItem[]; nextCursor: string | null }> {
  const input = queueInputSchema.parse(rawInput);
  const where = filtersOf(input, await visibleFor(tx, viewer));
  if (input.cursor) {
    const c = decodeCursor(input.cursor);
    where.push(sql`(${paymentEvent.occurredAt}, ${paymentEvent.id}) < (${c.at.toISOString()}::timestamptz, ${c.id}::uuid)`);
  }
  const rows = await tx
    .select({ event: paymentEvent, transition: paymentTransition })
    .from(paymentEvent)
    .innerJoin(paymentTransition, current())
    .where(and(...where))
    .orderBy(desc(paymentEvent.occurredAt), desc(paymentEvent.id))
    .limit(input.limit + 1);
  const page = rows.slice(0, input.limit);
  const refs = await accountRefsById(tx, page.flatMap((r) => (r.transition.accountId ? [r.transition.accountId] : [])));
  const claims = await openClaimCounts(tx, page.map((r) => r.event.providerReference));
  const items = page.map(({ event, transition }): QueueItem => {
    const ref = transition.accountId ? refs.get(transition.accountId) : undefined;
    return {
      id: event.id,
      channel: event.channel,
      providerReference: event.providerReference,
      amount: event.amount,
      currency: event.currency,
      accountReference: event.accountReference,
      payerPhone: event.payerPhone,
      payerName: event.payerName,
      occurredAt: event.occurredAt,
      recordedAt: event.recordedAt,
      duplicateOfEventId: event.duplicateOfEventId,
      state: transition.toState,
      stateSince: transition.occurredAt,
      stateReason: transition.reason,
      accountId: transition.accountId,
      accountNumber: ref?.number ?? null,
      customerName: ref?.customerName ?? null,
      transactionId: transition.transactionId,
      openClaims: claims.get(event.providerReference) ?? 0,
    };
  });
  const last = page[page.length - 1];
  return { items, nextCursor: rows.length > input.limit && last ? `${last.event.occurredAt.toISOString()}|${last.event.id}` : null };
}

/** How many payments are in each state, for the queue's tabs. */
export async function paymentCounts(tx: Transaction, viewer: Viewer): Promise<Record<PaymentState, number>> {
  const where = filtersOf(queueInputSchema.parse({}), await visibleFor(tx, viewer));
  const rows = await tx
    .select({ state: paymentTransition.toState, n: count() })
    .from(paymentEvent)
    .innerJoin(paymentTransition, current())
    .where(and(...where))
    .groupBy(paymentTransition.toState);
  const out = Object.fromEntries(PAYMENT_STATES.map((s) => [s, 0])) as Record<PaymentState, number>;
  for (const r of rows) out[r.state] = r.n;
  return out;
}

export interface PaymentDetail {
  payment: QueueItem;
  payload: unknown;
  history: TransitionRow[];
  /** Phone and name candidates for staff; shown, never applied (P-03). */
  candidates: AccountCandidate[];
  /** The receipt issued when it was posted (P-10); a cancelled receipt is a `reversed` payment. */
  receipt: { id: string; number: string; issuedAt: Date } | null;
}

export async function paymentDetail(tx: Transaction, viewer: Viewer, eventId: string): Promise<PaymentDetail> {
  const notFound = new TRPCError({ code: "NOT_FOUND", message: "Payment not found" });
  const event = await eventById(tx, eventId);
  const last = event ? await latestTransition(tx, eventId) : undefined;
  if (!event || !last) throw notFound;
  if (viewer.scope.kind !== "all" && (!last.accountId || !(await visibleAccountIds(tx, viewer)).includes(last.accountId))) throw notFound;
  const refs = await accountRefsById(tx, last.accountId ? [last.accountId] : []);
  const ref = last.accountId ? refs.get(last.accountId) : undefined;
  const payment: QueueItem = {
    id: event.id,
    channel: event.channel,
    providerReference: event.providerReference,
    amount: event.amount,
    currency: event.currency,
    accountReference: event.accountReference,
    payerPhone: event.payerPhone,
    payerName: event.payerName,
    occurredAt: event.occurredAt,
    recordedAt: event.recordedAt,
    duplicateOfEventId: event.duplicateOfEventId,
    state: last.toState,
    stateSince: last.occurredAt,
    stateReason: last.reason,
    accountId: last.accountId,
    accountNumber: ref?.number ?? null,
    customerName: ref?.customerName ?? null,
    transactionId: last.transactionId,
    openClaims: (await openClaimCounts(tx, [event.providerReference])).get(event.providerReference) ?? 0,
  };
  const candidates = last.accountId ? [] : await accountCandidates(tx, { phone: event.payerPhone, name: event.payerName });
  const receipt = await receiptOf(tx, eventId);
  return { payment, payload: event.payload, history: await transitionsOf(tx, eventId), candidates, receipt: receipt ? { id: receipt.id, number: receipt.number, issuedAt: receipt.issuedAt } : null };
}
