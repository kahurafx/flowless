import type { Transaction } from "@flowless/db";
import { finalBillPending as pendingLog, FINAL_BILL_PENDING_REASONS } from "@flowless/db/schema/billing";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { finalBillPending as pendingEvent, finalBillResolved as resolvedEvent } from "./events";
import { derivedId } from "./derived-id";

/*
 * The "final bill pending" queue (B-12): an append-only log (`billing.final_bill_pending`) with one `pending` row per
 * field disconnection that was not billed at once, closed by one `issued`, `skipped` or `superseded` row. The status is
 * derived. The item has a visible exception (FINAL_BILL_PENDING, owner and age) that closing it resolves.
 */

type Row = typeof pendingLog.$inferSelect;
export type PendingStatus = "pending" | "issued" | "skipped" | "superseded";

export const pendingIdOf = (disconnectionEventId: string) => derivedId(`final-pending:${disconnectionEventId}`);
export const pendingKey = (pendingId: string) => `final_pending:${pendingId}`;
export const turnOffFeeKey = (disconnectionEventId: string) => `turnoff-fee:${disconnectionEventId}`;

/** What is kept in the head row's `data`. */
export interface PendingData {
  turnOffFeeChargeItemCode?: string | null;
  turnOffFeeChargeItemId?: string | null;
  heldCode?: string;
  /** The disconnection job, for the photo of a reading entered later (M-04). */
  workOrderId?: string;
  [key: string]: unknown;
}

async function log(tx: Transaction, pendingId: string): Promise<Row[]> {
  return tx.select().from(pendingLog).where(eq(pendingLog.pendingId, pendingId)).orderBy(asc(pendingLog.seq));
}

export function present(rows: Row[]) {
  const head = rows.find((r) => r.event === "pending")!;
  const end = rows.find((r) => r.event !== "pending");
  return {
    id: head.id,
    accountId: head.accountId,
    servicePointId: head.servicePointId,
    disconnectionEventId: head.disconnectionEventId,
    period: head.period,
    dial: head.dial,
    rollover: head.rollover,
    readingId: head.readingId,
    reason: head.reason!,
    detail: head.detail,
    data: (head.data ?? {}) as PendingData,
    occurredAt: head.occurredAt,
    exceptionId: head.exceptionId,
    status: (end ? end.event : "pending") as PendingStatus,
    documentId: end?.documentId ?? null,
    closedAt: end?.createdAt ?? null,
    closedNote: end?.detail ?? null,
    closedByUserId: end?.actorUserId ?? null,
    openedByUserId: head.actorUserId,
    createdAt: head.createdAt,
    events: rows.map((r) => ({ id: r.id, event: r.event, detail: r.detail, documentId: r.documentId, actorUserId: r.actorUserId, source: r.source, createdAt: r.createdAt })),
  };
}
export type PendingView = ReturnType<typeof present>;

export async function pendingById(tx: Transaction, id: string): Promise<PendingView | null> {
  const rows = await log(tx, id);
  return rows.length ? present(rows) : null;
}

export async function pendingForEvent(tx: Transaction, disconnectionEventId: string): Promise<PendingView | null> {
  const [head] = await tx.select({ id: pendingLog.id }).from(pendingLog).where(and(eq(pendingLog.event, "pending"), eq(pendingLog.disconnectionEventId, disconnectionEventId)));
  return head ? pendingById(tx, head.id) : null;
}

/** The account's items that are still pending, oldest first. */
export async function openForAccount(tx: Transaction, accountId: string): Promise<PendingView[]> {
  const heads = await tx
    .select({ id: pendingLog.id })
    .from(pendingLog)
    .where(and(eq(pendingLog.accountId, accountId), eq(pendingLog.event, "pending"), sql`not exists (select 1 from billing.final_bill_pending r where r.pending_id = ${pendingLog.id} and r.event <> 'pending')`))
    .orderBy(asc(pendingLog.seq));
  const out: PendingView[] = [];
  for (const h of heads) out.push((await pendingById(tx, h.id))!);
  return out;
}

export interface OpenPending {
  disconnectionEventId: string;
  accountId: string;
  servicePointId?: string | undefined;
  period: string;
  dial?: number | undefined;
  rollover?: boolean | undefined;
  readingId?: string | undefined;
  reason: (typeof FINAL_BILL_PENDING_REASONS)[number];
  detail: string;
  data: PendingData;
  occurredAt: Date;
}

/** Records the pending item and its exception. Idempotent: a second call for the event returns the first. */
export async function openPending(env: ActionEnv, input: OpenPending): Promise<{ item: PendingView; replayed: boolean }> {
  const earlier = await pendingForEvent(env.tx, input.disconnectionEventId);
  if (earlier) {
    if (earlier.accountId !== input.accountId) throw new TRPCError({ code: "CONFLICT", message: "That disconnection event belongs to another account" });
    return { item: earlier, replayed: true };
  }
  const id = pendingIdOf(input.disconnectionEventId);
  const exception = await raiseException(env.tx, env.organizationId, {
    type: "FINAL_BILL_PENDING",
    source: "billing",
    title: `Final bill pending for ${input.period}`,
    detail: input.detail,
    subject: { kind: "account", ref: input.accountId },
    ownerUserId: env.actor.userId,
    dedupeKey: pendingKey(id),
  });
  await env.tx.insert(pendingLog).values({
    id,
    pendingId: id,
    organizationId: env.organizationId,
    event: "pending",
    accountId: input.accountId,
    servicePointId: input.servicePointId ?? null,
    disconnectionEventId: input.disconnectionEventId,
    period: input.period,
    dial: input.dial ?? null,
    rollover: input.rollover ?? false,
    readingId: input.readingId ?? null,
    reason: input.reason,
    detail: input.detail,
    data: input.data,
    exceptionId: exception.id,
    occurredAt: input.occurredAt,
    actorUserId: env.actor.userId,
    source: env.source,
  });
  await env.audit({ action: "billing.final_bill_pending", subjectType: "final_bill_pending", subjectId: id, after: { accountId: input.accountId, period: input.period, reason: input.reason, exceptionId: exception.id } });
  await env.publish(pendingEvent, { pendingId: id, accountId: input.accountId, disconnectionEventId: input.disconnectionEventId, period: input.period, reason: input.reason });
  return { item: (await pendingById(env.tx, id))!, replayed: false };
}

/** Closes an open item with its one terminal event and resolves the exception. */
export async function closePending(env: ActionEnv, item: PendingView, event: "issued" | "skipped" | "superseded", input: { detail: string; documentId?: string | undefined; data?: Record<string, unknown> | undefined; eventId?: string | undefined }): Promise<PendingView> {
  await env.tx.insert(pendingLog).values({
    ...(input.eventId ? { id: input.eventId } : {}),
    pendingId: item.id,
    organizationId: env.organizationId,
    event,
    accountId: item.accountId,
    servicePointId: item.servicePointId,
    disconnectionEventId: item.disconnectionEventId,
    period: item.period,
    detail: input.detail,
    documentId: input.documentId ?? null,
    data: input.data ?? null,
    actorUserId: env.actor.userId,
    source: env.source,
  });
  await resolveByDedupeKey(env.tx, pendingKey(item.id), `${event}: ${input.detail}`.slice(0, 500));
  await env.audit({ action: `billing.final_bill_${event}`, subjectType: "final_bill_pending", subjectId: item.id, after: { documentId: input.documentId ?? null }, reason: input.detail });
  await env.publish(resolvedEvent, { pendingId: item.id, accountId: item.accountId, disconnectionEventId: item.disconnectionEventId, outcome: event, documentId: input.documentId ?? null });
  return (await pendingById(env.tx, item.id))!;
}

export const listInput = z
  .object({
    accountId: z.uuid().optional(),
    status: z.enum(["pending", "issued", "skipped", "superseded"]).optional(),
    /** "YYYY-MM" */
    period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
    limit: z.number().int().min(1).max(200).default(50),
  })
  .default({ limit: 50 });

export async function listPending(tx: Transaction, input: z.infer<typeof listInput>, accountIds?: string[]): Promise<PendingView[]> {
  if (accountIds && accountIds.length === 0) return [];
  const terminal = (event: string) => sql`exists (select 1 from billing.final_bill_pending r where r.pending_id = ${pendingLog.id} and r.event = ${event})`;
  const heads = await tx
    .select({ id: pendingLog.id })
    .from(pendingLog)
    .where(
      and(
        eq(pendingLog.event, "pending"),
        input.accountId ? eq(pendingLog.accountId, input.accountId) : undefined,
        input.period ? eq(pendingLog.period, input.period) : undefined,
        accountIds ? inArray(pendingLog.accountId, accountIds) : undefined,
        input.status === "pending" ? sql`not exists (select 1 from billing.final_bill_pending r where r.pending_id = ${pendingLog.id} and r.event <> 'pending')` : undefined,
        input.status && input.status !== "pending" ? terminal(input.status) : undefined,
      ),
    )
    .orderBy(desc(pendingLog.seq))
    .limit(input.limit);
  const out: PendingView[] = [];
  for (const h of heads) out.push((await pendingById(tx, h.id))!);
  return out;
}

/** The item a reconnection superseded, found by the reconnection's id (kept in the closing event's data). */
export async function supersededBy(tx: Transaction, reconnectionId: string): Promise<PendingView | null> {
  const [end] = await tx
    .select({ pendingId: pendingLog.pendingId })
    .from(pendingLog)
    .where(and(eq(pendingLog.event, "superseded"), sql`${pendingLog.data}->>'reconnectionId' = ${reconnectionId}`))
    .limit(1);
  return end ? pendingById(tx, end.pendingId) : null;
}
