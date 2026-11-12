import type { Transaction } from "@flowless/db";
import { writeOffEvent, writeOffRequest } from "@flowless/db/schema/collections";
import { WRITE_OFF_KINDS, type WriteOffEventKind, type WriteOffKind, type WriteOffStatus } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { systemEnv, type ActionEnv, type UserActionEnv } from "../../kernel/action-env";
import { defineApprovalConsumer, type ApprovalDef, type RequestApproval } from "../../kernel/approval-store";
import { readSetting } from "../../kernel/config-store";
import { defineEvent } from "../../kernel/events";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { accountRefsById, accountVisibleTo, type Viewer } from "../accounts";
import { postWriteOff, writeOffPosition } from "../billing";
import { getTask, isOpen, moveTask } from "./tasks";
import { PENALTY_WAIVER_KIND, penaltyWaiverApproval, WRITE_OFF_KIND, writeOffApproval, writeOffSetting } from "./write-off-config";

/*
 * Write-off and penalty waiver by reason code and approval (D-05). A request is a client-minted row (insert-only)
 * plus a K-05 approval; the approval's outcome is applied by the consumer below, which posts a typed credit through
 * Billing's published `postWriteOff` (never a table). The log `write_off_event` is the status: requested, one decision,
 * posted once, or post_failed (a visible exception with the requester as owner until a retry posts it). A write-off
 * approved here also serves as the approval a termination cites (Accounts' acceptor port, registered by this module).
 */

type RequestRow = typeof writeOffRequest.$inferSelect;
type EventRow = typeof writeOffEvent.$inferSelect;

const money = z.string().regex(/^\d+$/);

export const writeOffRequested = defineEvent(
  "collections.write_off_requested",
  z.object({ requestId: z.uuid(), approvalId: z.uuid(), kind: z.enum(WRITE_OFF_KINDS), accountId: z.uuid(), amount: money, reasonCode: z.string(), taskId: z.uuid().nullable() }),
);
export const writeOffPosted = defineEvent(
  "collections.write_off_posted",
  z.object({ requestId: z.uuid(), kind: z.enum(WRITE_OFF_KINDS), accountId: z.uuid(), requested: money, posted: money, documentIds: z.array(z.uuid()) }),
);
export const writeOffFailed = defineEvent(
  "collections.write_off_failed",
  z.object({ requestId: z.uuid(), kind: z.enum(WRITE_OFF_KINDS), accountId: z.uuid(), reason: z.string() }),
);

const approvalFor = (kind: WriteOffKind) => (kind === "write_off" ? writeOffApproval : penaltyWaiverApproval);
const kindOfApproval = (key: string): WriteOffKind => (key === WRITE_OFF_KIND ? "write_off" : "penalty_waiver");
const exceptionKey = (requestId: string) => `write_off:${requestId}`;
const postKey = (requestId: string) => `writeoff:${requestId}`;
const refuse = (message: string, code: "BAD_REQUEST" | "NOT_FOUND" | "CONFLICT" | "PRECONDITION_FAILED" = "BAD_REQUEST") => new TRPCError({ code, message });

/** The status from the log, pure. */
export function statusOf(kinds: readonly WriteOffEventKind[]): WriteOffStatus {
  if (kinds.includes("posted")) return "posted";
  if (kinds.includes("rejected")) return "rejected";
  if (kinds.includes("cancelled")) return "cancelled";
  if (kinds.includes("approved")) return "approved";
  return "pending";
}

export const requestInput = z.object({
  /** Client-minted: the same id again is a replay. */
  id: z.uuid(),
  kind: z.enum(WRITE_OFF_KINDS),
  accountId: z.uuid(),
  amount: z.bigint().positive(),
  reasonCode: z.string(),
  note: z.string().trim().min(1, "Say why").max(2000),
  /** The collector task it comes from, when it does. */
  taskId: z.uuid().optional(),
});
export type RequestInput = z.infer<typeof requestInput>;

/** Everything the requesting person's procedure context offers: the transaction env and the approval ask. */
export interface RequestContext {
  env: UserActionEnv;
  viewer: Viewer;
  askApproval(def: ApprovalDef, input: Omit<RequestApproval, "requestedByUserId">): Promise<{ id: string }>;
}

export async function requestWriteOff(rc: RequestContext, input: RequestInput) {
  const { env } = rc;
  const { tx } = env;
  const [earlier] = await tx.select().from(writeOffRequest).where(eq(writeOffRequest.id, input.id));
  if (earlier) {
    if (earlier.accountId !== input.accountId || earlier.kind !== input.kind || earlier.amount !== input.amount || earlier.requestedByUserId !== env.actor.userId) {
      throw refuse("That id was used for a different request", "CONFLICT");
    }
    return { request: earlier, replayed: true };
  }
  const config = (await readSetting(tx, writeOffSetting)).value;
  const reason = config.reasons.find((r) => r.code === input.reasonCode && r.active && r.kinds.includes(input.kind));
  if (!reason) throw refuse("Choose a reason that applies to this kind of request");
  if (reason.maxAmount !== undefined && input.amount > BigInt(reason.maxAmount)) throw refuse(`${reason.label} allows at most ${reason.maxAmount} minor units`);
  if (!(await accountVisibleTo(tx, rc.viewer, input.accountId))) throw refuse("Account not found", "NOT_FOUND");
  const refs = await accountRefsById(tx, [input.accountId]);
  const ref = refs.get(input.accountId);
  if (!ref) throw refuse("Account not found", "NOT_FOUND");

  const position = await writeOffPosition(tx, input.accountId);
  if (input.kind === "write_off") {
    if (position.balance <= 0n) throw refuse("The account owes nothing to write off");
    if (input.amount > position.balance) throw refuse("The write-off is more than the balance owing");
  } else {
    if (position.waivablePenalty <= 0n) throw refuse("There are no penalty charges standing on this account");
    if (input.amount > position.waivablePenalty) throw refuse("The waiver is more than the penalty charges standing");
  }
  if (input.taskId) {
    const task = await getTask(tx, input.taskId);
    if (task.accountId !== input.accountId) throw refuse("That task belongs to another account");
  }

  const def = approvalFor(input.kind);
  const approval = await rc.askApproval(def, {
    // The account id: one pending request per kind and account, and what a termination cites for its write-off.
    subjectRef: input.accountId,
    title: `${input.kind === "write_off" ? "Write off" : "Waive penalties on"} ${ref.number}`,
    amount: input.amount,
    reasonCode: input.reasonCode,
    note: input.note,
    payload: { accountId: input.accountId, number: ref.number, requestId: input.id, kind: input.kind },
  });
  const [request] = await tx
    .insert(writeOffRequest)
    .values({
      id: input.id,
      organizationId: env.organizationId,
      kind: input.kind,
      accountId: input.accountId,
      amount: input.amount,
      reasonCode: input.reasonCode,
      note: input.note,
      taskId: input.taskId ?? null,
      approvalId: approval.id,
      requestedByUserId: env.actor.userId,
    })
    .returning();
  await tx.insert(writeOffEvent).values({ organizationId: env.organizationId, requestId: input.id, kind: "requested", actorUserId: env.actor.userId, note: input.note });
  if (input.taskId) {
    const task = await getTask(tx, input.taskId);
    if (isOpen(task.status)) await moveTask(env, input.taskId, { kind: "noted", note: `${input.kind === "write_off" ? "Write-off" : "Penalty waiver"} requested (${input.reasonCode})` });
  }
  await env.audit({
    action: "collections.write_off_request",
    subjectType: "account",
    subjectId: input.accountId,
    after: { requestId: input.id, kind: input.kind, amount: input.amount.toString(), reasonCode: input.reasonCode, approvalId: approval.id, taskId: input.taskId ?? null },
    reason: input.note,
  });
  await env.publish(writeOffRequested, { requestId: input.id, approvalId: approval.id, kind: input.kind, accountId: input.accountId, amount: input.amount.toString(), reasonCode: input.reasonCode, taskId: input.taskId ?? null });
  return { request: request!, replayed: false };
}

export async function eventsOfRequest(tx: Transaction, requestId: string): Promise<EventRow[]> {
  return tx.select().from(writeOffEvent).where(eq(writeOffEvent.requestId, requestId)).orderBy(asc(writeOffEvent.createdAt));
}

export async function presentRequests(tx: Transaction, rows: readonly RequestRow[]) {
  if (rows.length === 0) return [];
  const events = await tx.select().from(writeOffEvent).where(inArray(writeOffEvent.requestId, rows.map((r) => r.id))).orderBy(asc(writeOffEvent.createdAt));
  const by = new Map<string, EventRow[]>();
  for (const e of events) by.set(e.requestId, [...(by.get(e.requestId) ?? []), e]);
  const refs = await accountRefsById(tx, [...new Set(rows.map((r) => r.accountId))]);
  return rows.map((r) => {
    const log = by.get(r.id) ?? [];
    const posted = log.find((e) => e.kind === "posted");
    const failures = log.filter((e) => e.kind === "post_failed");
    return {
      id: r.id,
      kind: r.kind,
      accountId: r.accountId,
      accountNumber: refs.get(r.accountId)?.number ?? null,
      customerName: refs.get(r.accountId)?.customerName ?? null,
      amount: r.amount,
      reasonCode: r.reasonCode,
      note: r.note,
      taskId: r.taskId,
      approvalId: r.approvalId,
      requestedByUserId: r.requestedByUserId,
      createdAt: r.createdAt,
      status: statusOf(log.map((e) => e.kind)),
      postedAmount: posted ? BigInt((posted.detail as { posted?: string } | null)?.posted ?? "0") : null,
      documentIds: posted ? ((posted.detail as { documentIds?: string[] } | null)?.documentIds ?? []) : [],
      lastFailure: failures.length ? ((failures[failures.length - 1]!.detail as { reason?: string } | null)?.reason ?? null) : null,
      events: log.map((e) => ({ id: e.id, kind: e.kind, actorUserId: e.actorUserId, note: e.note, detail: e.detail, createdAt: e.createdAt })),
    };
  });
}

export async function listWriteOffs(tx: Transaction, f: { accountId?: string | undefined; kind?: WriteOffKind | undefined; limit: number; offset: number }, visible?: readonly string[]) {
  const wheres = [f.accountId ? eq(writeOffRequest.accountId, f.accountId) : undefined, f.kind ? eq(writeOffRequest.kind, f.kind) : undefined, visible ? inArray(writeOffRequest.accountId, [...visible]) : undefined].filter((w) => w !== undefined);
  const rows = await tx.select().from(writeOffRequest).where(wheres.length ? and(...wheres) : undefined).orderBy(desc(writeOffRequest.createdAt), desc(writeOffRequest.id)).limit(f.limit).offset(f.offset);
  return presentRequests(tx, rows);
}

export async function getRequest(tx: Transaction, id: string): Promise<RequestRow> {
  const [row] = await tx.select().from(writeOffRequest).where(eq(writeOffRequest.id, id));
  if (!row) throw refuse("Request not found", "NOT_FOUND");
  return row;
}

/**
 * Posts an approved request through Billing, or records why it could not: the post runs in a savepoint, so a refusal
 * leaves no half-posted credit; `post_failed` and the exception are written outside it. Repeating it after it posted
 * does nothing (the log has `posted`, and Billing's key replays anyway).
 */
export async function attemptPost(env: ActionEnv, request: RequestRow): Promise<{ outcome: "posted" | "nothing_owing" | "failed" | "already_posted"; reason?: string }> {
  const { tx, organizationId } = env;
  const log = await eventsOfRequest(tx, request.id);
  if (log.some((e) => e.kind === "posted")) return { outcome: "already_posted" };
  if (!log.some((e) => e.kind === "approved")) throw refuse("The request is not approved", "PRECONDITION_FAILED");
  const config = (await readSetting(tx, writeOffSetting)).value;
  try {
    const result = await tx.transaction((sp) =>
      postWriteOff(
        { ...env, tx: sp as unknown as Transaction },
        {
          idempotencyKey: postKey(request.id),
          accountId: request.accountId,
          kind: request.kind,
          amount: request.amount,
          approvalId: request.approvalId,
          approvalKind: request.kind === "write_off" ? WRITE_OFF_KIND : PENALTY_WAIVER_KIND,
          reasonCode: request.reasonCode,
          reason: request.note,
          invoiceTypeCode: config.invoiceTypeCode,
          source: { writeOffRequestId: request.id, taskId: request.taskId },
        },
      ),
    );
    const documentIds = result.outcome === "posted" ? result.documentIds : [];
    const posted = result.outcome === "posted" ? result.posted : 0n;
    await tx.insert(writeOffEvent).values({
      organizationId,
      requestId: request.id,
      kind: "posted",
      actorUserId: env.actor.userId,
      note: result.outcome === "nothing_owing" ? result.message : null,
      detail: { posted: posted.toString(), documentIds },
    });
    await resolveByDedupeKey(tx, exceptionKey(request.id), "Posted");
    await env.audit({ action: "collections.write_off_post", subjectType: "account", subjectId: request.accountId, after: { requestId: request.id, kind: request.kind, requested: request.amount.toString(), posted: posted.toString(), documentIds } });
    await env.publish(writeOffPosted, { requestId: request.id, kind: request.kind, accountId: request.accountId, requested: request.amount.toString(), posted: posted.toString(), documentIds });
    return { outcome: result.outcome === "posted" ? "posted" : "nothing_owing" };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await tx.insert(writeOffEvent).values({ organizationId, requestId: request.id, kind: "post_failed", actorUserId: env.actor.userId, detail: { reason } });
    await raiseException(tx, organizationId, {
      type: "WRITE_OFF_NOT_POSTED",
      source: "collections",
      title: `${request.kind === "write_off" ? "Write-off" : "Penalty waiver"} approved but not posted`,
      detail: `${reason}. Fix the cause and retry the posting from the request (collections write-offs, retry).`,
      subject: { kind: "account", ref: request.accountId },
      ownerUserId: request.requestedByUserId,
      dedupeKey: exceptionKey(request.id),
    });
    await env.publish(writeOffFailed, { requestId: request.id, kind: request.kind, accountId: request.accountId, reason });
    return { outcome: "failed", reason };
  }
}

/** Applies an approval's outcome (K-05): records the decision once, then posts if approved. Delivering the same event again changes nothing. */
async function apply(ctx: { tx: Transaction; organizationId: string }, decided: { requestId: string; kind: string; outcome: "approved" | "rejected" | "cancelled" }) {
  const { tx, organizationId } = ctx;
  const [request] = await tx.select().from(writeOffRequest).where(eq(writeOffRequest.approvalId, decided.requestId));
  if (!request || request.kind !== kindOfApproval(decided.kind)) return;
  const env = systemEnv(tx, organizationId);
  const [inserted] = await tx
    .insert(writeOffEvent)
    .values({ organizationId, requestId: request.id, kind: decided.outcome, actorUserId: null })
    .onConflictDoNothing()
    .returning({ id: writeOffEvent.id });
  if (inserted) {
    await env.audit({ action: `collections.write_off_${decided.outcome}`, subjectType: "account", subjectId: request.accountId, after: { requestId: request.id, approvalId: decided.requestId, kind: request.kind } });
  }
  if (decided.outcome === "approved") await attemptPost(env, request);
}

export const applyWriteOffDecision = defineApprovalConsumer(writeOffApproval, "collections.apply_write_off_decision", (ctx, decided) => apply(ctx, decided));
export const applyWaiverDecision = defineApprovalConsumer(penaltyWaiverApproval, "collections.apply_penalty_waiver_decision", (ctx, decided) => apply(ctx, decided));

/** Accounts' termination asks whether this approval is a write-off of the account (it is, if it is ours, for that account). */
export const acceptsAsTerminationWriteOff = (_tx: Transaction, approval: { kind: string; subjectRef: string }, accountId: string) => approval.kind === WRITE_OFF_KIND && approval.subjectRef === accountId;
