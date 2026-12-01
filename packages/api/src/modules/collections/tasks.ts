import type { Transaction } from "@flowless/db";
import { collectionTask, collectionTaskEvent } from "@flowless/db/schema/collections";
import { OPEN_TASK_STATUSES, STAGE_ACTIONS, TASK_OUTCOMES, TASK_STATUSES, type TaskEventKind, type TaskStatus, daysBetween, todayIn } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { isUniqueViolation } from "../../kernel/pg-errors";
import { tidy } from "../../kernel/text";
import { taskChanged, taskCreated } from "./events";

/*
 * Collector tasks (D-01). A task is created by an evaluation run and worked by a collector: assigned (to an
 * organization member), started, noted, completed with an outcome or cancelled with a reason. Every step is an
 * insert-only `collection_task_event` and the task row follows it (the database refuses any change the newest
 * event does not describe), so age, owner, status and outcome notes are always the log's.
 */

export type TaskRow = typeof collectionTask.$inferSelect;
export type TaskEventRow = typeof collectionTaskEvent.$inferSelect;

export const isOpen = (status: TaskStatus) => (OPEN_TASK_STATUSES as readonly string[]).includes(status);

export const presentTask = (row: TaskRow, timeZone: string, account?: { number: string; customerName: string } | null) => ({
  id: row.id,
  accountId: row.accountId,
  accountNumber: account?.number ?? null,
  customerName: account?.customerName ?? null,
  stageKey: row.stageKey,
  stageName: row.stageName,
  action: row.action,
  status: row.status,
  assigneeUserId: row.assigneeUserId,
  overdueAmount: row.overdueAmount,
  daysOverdue: row.daysOverdue,
  oldestDueOn: row.oldestDueOn,
  includesImported: row.includesImported,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  closedAt: row.closedAt,
  /** The organization's calendar days from the day the task was raised to today (or the day it closed): 0 is the same day. */
  ageDays: Math.max(0, daysBetween(todayIn(timeZone, row.createdAt), todayIn(timeZone, row.closedAt ?? new Date()))),
});

export const presentTaskEvent = (e: TaskEventRow) => ({
  id: e.id,
  seq: e.seq,
  kind: e.kind,
  fromStatus: e.fromStatus,
  toStatus: e.toStatus,
  assigneeUserId: e.assigneeUserId,
  outcome: e.outcome,
  note: e.note,
  actorUserId: e.actorUserId,
  source: e.source,
  createdAt: e.createdAt,
});

const notFound = () => new TRPCError({ code: "NOT_FOUND", message: "Task not found" });

export async function getTask(tx: Transaction, id: string, lock = false): Promise<TaskRow> {
  const query = tx.select().from(collectionTask).where(eq(collectionTask.id, id));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw notFound();
  return row;
}

export const taskFilter = z.object({
  status: z.enum(TASK_STATUSES).optional(),
  /** Open and in progress together. */
  open: z.boolean().optional(),
  action: z.enum(STAGE_ACTIONS).optional(),
  stageKey: z.string().min(1).max(40).optional(),
  accountId: z.uuid().optional(),
  assigneeUserId: z.uuid().optional(),
  unassigned: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).default(100),
  offset: z.number().int().min(0).default(0),
});

export async function listTasks(tx: Transaction, f: z.infer<typeof taskFilter>) {
  return tx
    .select()
    .from(collectionTask)
    .where(
      and(
        f.status ? eq(collectionTask.status, f.status) : undefined,
        f.open ? inArray(collectionTask.status, [...OPEN_TASK_STATUSES]) : undefined,
        f.action ? eq(collectionTask.action, f.action) : undefined,
        f.stageKey ? eq(collectionTask.stageKey, f.stageKey) : undefined,
        f.accountId ? eq(collectionTask.accountId, f.accountId) : undefined,
        f.assigneeUserId ? eq(collectionTask.assigneeUserId, f.assigneeUserId) : undefined,
        f.unassigned ? sql`${collectionTask.assigneeUserId} is null` : undefined,
      ),
    )
    .orderBy(asc(collectionTask.createdAt), asc(collectionTask.id))
    .limit(f.limit)
    .offset(f.offset);
}

export async function eventsOf(tx: Transaction, taskId: string): Promise<TaskEventRow[]> {
  return tx.select().from(collectionTaskEvent).where(eq(collectionTaskEvent.taskId, taskId)).orderBy(asc(collectionTaskEvent.seq));
}

export interface NewTask {
  accountId: string;
  stageKey: string;
  stageName: string;
  action: (typeof STAGE_ACTIONS)[number];
  overdueAmount: bigint;
  daysOverdue: number;
  oldestDueOn: string;
  includesImported: boolean;
  runId: string | null;
}

/** Raises a task. Null when one is already open for the account and stage (a parallel run got there first). */
export async function createTask(env: ActionEnv, input: NewTask): Promise<TaskRow | null> {
  let row: TaskRow;
  try {
    [row] = (await env.tx.transaction((sp) => sp.insert(collectionTask).values({ organizationId: env.organizationId, ...input }).returning())) as [TaskRow];
  } catch (error) {
    if (isUniqueViolation(error)) return null;
    throw error;
  }
  await env.tx.insert(collectionTaskEvent).values({ organizationId: env.organizationId, taskId: row.id, kind: "created", toStatus: "open", actorUserId: env.actor.userId, source: env.source });
  await env.audit({ action: "collections.task_create", subjectType: "collections_task", subjectId: row.id, after: { accountId: row.accountId, stage: row.stageKey, action: row.action, overdueAmount: row.overdueAmount.toString(), daysOverdue: row.daysOverdue } });
  await env.publish(taskCreated, {
    taskId: row.id,
    accountId: row.accountId,
    stageKey: row.stageKey,
    stageName: row.stageName,
    action: row.action,
    overdueAmount: row.overdueAmount.toString(),
    daysOverdue: row.daysOverdue,
    includesImported: row.includesImported,
  });
  return row;
}

export interface Move {
  /** The client's event id: the same id again returns the task as it is. */
  id?: string | undefined;
  kind: Exclude<TaskEventKind, "created">;
  assigneeUserId?: string | null | undefined;
  outcome?: (typeof TASK_OUTCOMES)[number] | undefined;
  note?: string | null | undefined;
}

async function requireMember(env: ActionEnv, userId: string) {
  const [m] = await env.tx.execute<{ ok: boolean }>(sql`select kernel.is_member(${env.organizationId}::uuid, ${userId}::uuid) as ok`);
  if (!m?.ok) throw new TRPCError({ code: "BAD_REQUEST", message: "The collector must be a member of this organization" });
}

/** One step on a task: validates, writes the event, then moves the row to match. Idempotent by the event id. */
export async function moveTask(env: ActionEnv, taskId: string, move: Move): Promise<{ task: TaskRow; replayed: boolean }> {
  const { tx } = env;
  if (move.id) {
    const [seen] = await tx.select().from(collectionTaskEvent).where(eq(collectionTaskEvent.id, move.id));
    if (seen) {
      if (seen.taskId !== taskId || seen.kind !== move.kind) throw new TRPCError({ code: "CONFLICT", message: "That id was used for another step" });
      return { task: await getTask(tx, taskId), replayed: true };
    }
  }
  const row = await getTask(tx, taskId, true);
  if (!isOpen(row.status)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `The task is ${row.status === "done" ? "done" : "cancelled"}; open a new one from the stage or record the follow-up on the account` });
  const note = move.note == null ? null : tidy(move.note) || null;

  let toStatus: TaskStatus = row.status;
  let assignee = row.assigneeUserId;
  switch (move.kind) {
    case "assigned":
      if (!move.assigneeUserId) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose who the task is for" });
      await requireMember(env, move.assigneeUserId);
      assignee = move.assigneeUserId;
      break;
    case "started":
      if (row.status !== "open") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The task is already started" });
      toStatus = "in_progress";
      assignee ??= env.actor.userId;
      break;
    case "noted":
      if (!note) throw new TRPCError({ code: "BAD_REQUEST", message: "Write the note" });
      break;
    case "completed":
      if (!move.outcome) throw new TRPCError({ code: "BAD_REQUEST", message: "Say what came of it" });
      toStatus = "done";
      break;
    case "cancelled":
      if (!note && !move.outcome) throw new TRPCError({ code: "BAD_REQUEST", message: "Give a reason for cancelling" });
      toStatus = "cancelled";
      break;
  }
  const [event] = await tx
    .insert(collectionTaskEvent)
    .values({
      ...(move.id ? { id: move.id } : {}),
      organizationId: env.organizationId,
      taskId,
      kind: move.kind,
      fromStatus: row.status,
      toStatus,
      assigneeUserId: assignee,
      outcome: move.outcome ?? null,
      note,
      actorUserId: env.actor.userId,
      source: env.source,
    })
    .returning();
  let task = row;
  if (toStatus !== row.status || assignee !== row.assigneeUserId) {
    const closing = toStatus === "done" || toStatus === "cancelled";
    [task] = (await tx
      .update(collectionTask)
      .set({ status: toStatus, assigneeUserId: assignee, updatedAt: new Date(), ...(closing ? { closedAt: new Date() } : {}) })
      .where(eq(collectionTask.id, taskId))
      .returning()) as [TaskRow];
  }
  await env.audit({
    action: `collections.task_${move.kind === "assigned" ? "assign" : move.kind === "started" ? "start" : move.kind === "noted" ? "note" : move.kind === "completed" ? "complete" : "cancel"}`,
    subjectType: "collections_task",
    subjectId: taskId,
    before: { status: row.status, assigneeUserId: row.assigneeUserId },
    after: { status: task.status, assigneeUserId: task.assigneeUserId, outcome: event!.outcome, note },
  });
  await env.publish(taskChanged, { taskId, accountId: task.accountId, stageKey: task.stageKey, action: task.action, kind: move.kind, status: task.status, assigneeUserId: task.assigneeUserId, outcome: event!.outcome });
  return { task, replayed: false };
}

/** The newest closed task of this account and stage with how it ended, for the repeat-after rule. */
export async function lastClosed(tx: Transaction, accountIds: readonly string[]): Promise<Map<string, { closedAt: Date; outcome: string | null }>> {
  const out = new Map<string, { closedAt: Date; outcome: string | null }>();
  if (accountIds.length === 0) return out;
  const rows = await tx
    .select({ accountId: collectionTask.accountId, stageKey: collectionTask.stageKey, closedAt: collectionTask.closedAt, taskId: collectionTask.id })
    .from(collectionTask)
    .where(and(inArray(collectionTask.accountId, [...accountIds]), inArray(collectionTask.status, ["done", "cancelled"])))
    .orderBy(desc(collectionTask.closedAt));
  const events = rows.length
    ? await tx
        .select({ taskId: collectionTaskEvent.taskId, outcome: collectionTaskEvent.outcome, kind: collectionTaskEvent.kind })
        .from(collectionTaskEvent)
        .where(and(inArray(collectionTaskEvent.taskId, rows.map((r) => r.taskId)), inArray(collectionTaskEvent.kind, ["completed", "cancelled"])))
    : [];
  const outcomeOf = new Map(events.map((e) => [e.taskId, e.outcome]));
  for (const r of rows) {
    const key = `${r.accountId}:${r.stageKey}`;
    if (!out.has(key) && r.closedAt) out.set(key, { closedAt: r.closedAt, outcome: outcomeOf.get(r.taskId) ?? null });
  }
  return out;
}

