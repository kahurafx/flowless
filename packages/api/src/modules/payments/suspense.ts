import type { Transaction } from "@flowless/db";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { ActionEnv, UserActionEnv } from "../../kernel/action-env";
import { openExceptionsByKey, raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { accountCandidates, accountRefsById, visibleAccountIds, type AccountCandidate, type Viewer } from "../accounts";
import { postMatched, type PostOutcome } from "./post";
import { listPayments, type QueueItem } from "./queue";
import { eventById, latestTransition, lockPayment, moveTo, type EventRow } from "./store";

/*
 * The suspense queue (P-06): unmatched payments wait for a person. Staff see phone and name
 * candidates (computed on read, from Accounts) but nothing is ever applied by itself: a person
 * assigns the payment to an account with a reason, which moves it `unmatched > matched` and posts
 * it like any matched payment; or rejects it with a reason (`unmatched > reversed`, nothing was
 * posted). Every unmatched payment holds an `UNMATCHED_PAYMENT` exception (NF-24) so it has an
 * age, and an owner once someone takes it in the exception queue.
 */

export const unmatchedKey = (eventId: string) => `payments.unmatched:${eventId}`;

export async function raiseUnmatched(env: { tx: Transaction; organizationId: string }, event: EventRow, why: string): Promise<void> {
  await raiseException(env.tx, env.organizationId, {
    type: "UNMATCHED_PAYMENT",
    source: "payments",
    title: `Payment ${event.providerReference} is in suspense`,
    detail: why,
    subject: { kind: "payment", ref: event.providerReference },
    dedupeKey: unmatchedKey(event.id),
  });
}

export const assignInputSchema = z.object({
  paymentEventId: z.uuid(),
  accountId: z.uuid(),
  reason: z.string().trim().min(1, "Say why").max(500),
});
export const rejectInputSchema = z.object({ paymentEventId: z.uuid(), reason: z.string().trim().min(1, "Say why").max(500) });

async function requireUnmatched(env: UserActionEnv, eventId: string) {
  await lockPayment(env.tx, eventId);
  const event = await eventById(env.tx, eventId);
  if (!event) throw new TRPCError({ code: "NOT_FOUND", message: "Payment not found" });
  const last = await latestTransition(env.tx, eventId);
  if (last?.toState !== "unmatched") throw new TRPCError({ code: "CONFLICT", message: `Only an unmatched payment can be resolved here; this one is ${last?.toState ?? "new"}` });
  return event;
}

/** Moves an unmatched payment to an account, closes its suspense exception and posts it. Shared with claims (P-07). */
export async function assignToAccount(env: ActionEnv, event: EventRow, accountId: string, accountNumber: string, reason: string, detail: Record<string, unknown>): Promise<PostOutcome> {
  await moveTo(env, event, "matched", { accountId, reason, detail: { ...detail, accountNumber } });
  await env.audit({ action: "payments.suspense_assigned", subjectType: "payment", subjectId: event.id, after: { accountId, accountNumber }, reason });
  await resolveByDedupeKey(env.tx, unmatchedKey(event.id), `Assigned to account ${accountNumber}`);
  return postMatched(env, event.id);
}

/** Assigns an unmatched payment to an account chosen by staff, then posts it. The account must be one the viewer can see (K-03). */
export async function assignSuspense(env: UserActionEnv, viewer: Viewer, input: z.infer<typeof assignInputSchema>): Promise<{ eventId: string; accountId: string; posting: PostOutcome }> {
  const { tx } = env;
  const event = await requireUnmatched(env, input.paymentEventId);
  const ref = (await accountRefsById(tx, [input.accountId])).get(input.accountId);
  if (!ref) throw new TRPCError({ code: "NOT_FOUND", message: "Account not found" });
  if (viewer.scope.kind !== "all" && !(await visibleAccountIds(tx, viewer)).includes(input.accountId)) throw new TRPCError({ code: "NOT_FOUND", message: "Account not found" });
  const posting = await assignToAccount(env, event, input.accountId, ref.number, input.reason, { resolution: "assigned_by_staff", resolvedByUserId: env.actor.userId });
  return { eventId: event.id, accountId: input.accountId, posting };
}

/** Refuses an unmatched payment (it was never posted, so there is nothing to reverse in the ledger). */
export async function rejectSuspense(env: UserActionEnv, input: z.infer<typeof rejectInputSchema>): Promise<{ eventId: string; state: "reversed" }> {
  const event = await requireUnmatched(env, input.paymentEventId);
  await moveTo(env, event, "reversed", { reason: input.reason, detail: { resolution: "rejected_by_staff", resolvedByUserId: env.actor.userId } });
  await env.audit({ action: "payments.suspense_rejected", subjectType: "payment", subjectId: event.id, reason: input.reason });
  await resolveByDedupeKey(env.tx, unmatchedKey(event.id), "Rejected by staff");
  return { eventId: event.id, state: "reversed" };
}

export interface SuspenseItem extends QueueItem {
  /** Whole hours in suspense since it was recorded. */
  ageHours: number;
  /** The exception queue's owner (NF-24); null while nobody has taken it. */
  ownerUserId: string | null;
  exceptionId: string | null;
  candidates: AccountCandidate[];
}

/** The oldest-first suspense list with age, owner and staff-only candidates. */
export async function listSuspense(tx: Transaction, viewer: Viewer, limit = 50): Promise<SuspenseItem[]> {
  const { items } = await listPayments(tx, viewer, { states: ["unmatched"], limit: Math.min(limit, 200) });
  const open = await openExceptionsByKey(tx, items.map((i) => unmatchedKey(i.id)));
  const now = Date.now();
  const out: SuspenseItem[] = [];
  for (const item of [...items].reverse()) {
    const ex = open.get(unmatchedKey(item.id));
    out.push({
      ...item,
      ageHours: Math.floor((now - item.recordedAt.getTime()) / 3_600_000),
      ownerUserId: ex?.ownerUserId ?? null,
      exceptionId: ex?.id ?? null,
      candidates: await accountCandidates(tx, { phone: item.payerPhone, name: item.payerName }),
    });
  }
  return out;
}
