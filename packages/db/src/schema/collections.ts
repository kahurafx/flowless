import { sql } from "drizzle-orm";
import { type AnyPgColumn, bigint, boolean, check, date, foreignKey, index, integer, jsonb, pgSchema, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { DISPUTE_EVENT_KINDS, DISPUTE_ORIGINS, DISPUTE_OUTCOMES, DISPUTE_STATUSES, COMMITMENT_EVENT_KINDS, EVALUATION_TRIGGERS, SERVICE_REQUEST_KINDS, SERVICE_REQUEST_MODES, SERVICE_REQUEST_RESULTS, STAGE_ACTIONS, TASK_EVENT_KINDS, TASK_OUTCOMES, TASK_STATUSES, WRITE_OFF_EVENT_KINDS, WRITE_OFF_KINDS } from "@flowless/shared-types";
import { tenantPolicy } from "../tenant";
import { organization } from "./auth";

/**
 * The Collections module (D-01, D-02): collector tasks, commitments and the evaluation run log.
 * Stages and commitment kinds are organization settings (the kernel config store), not tables.
 *
 * - `collection_task`: one per account, stage and episode of arrears. Only the working columns change
 *   (`status`, `assignee_user_id`, `closed_at`), and a trigger refuses a change the newest `collection_task_event`
 *   does not describe, so the task is always what its log says. At most one open task per account and stage.
 * - `collection_task_event`: insert-only. Created, assigned, started, noted, completed or cancelled, with the
 *   actor (null for the system), the outcome and a note.
 * - `commitment` with `commitment_installment` (the schedule) and `commitment_event`: all insert-only. A
 *   commitment's status is derived: no terminal event means active; whether it is in good standing is
 *   computed from the schedule and the payments received. `defaulted` is an event the daily job writes, once.
 * - `collection_run`: insert-only log of each evaluation (scheduled or on demand).
 * Account, user and run ids are opaque: Collections reads no other module's tables.
 */
export const collections = pgSchema("collections");

const organizationId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organization.id);

const oneOf = (column: AnyPgColumn, values: readonly string[]) => sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;
const stamp = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const collectionRun = collections.table(
  "collection_run",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    asOf: date("as_of", { mode: "string" }).notNull(),
    trigger: text("trigger", { enum: EVALUATION_TRIGGERS }).notNull(),
    actorUserId: uuid("actor_user_id"),
    /** Counts: accounts evaluated, tasks created and closed, notices sent, commitments defaulted or completed. */
    summary: jsonb("summary").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    unique("collection_run_organization_id_id_unique").on(t.organizationId, t.id),
    index("collection_run_idx").on(t.organizationId, t.createdAt),
    check("collection_run_trigger_valid", oneOf(t.trigger, EVALUATION_TRIGGERS)),
    tenantPolicy(t.organizationId),
  ],
);

export const collectionTask = collections.table(
  "collection_task",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    accountId: uuid("account_id").notNull(),
    /** The stage's key and name in the rules at the time (the rules may change later). */
    stageKey: text("stage_key").notNull(),
    stageName: text("stage_name").notNull(),
    action: text("action", { enum: STAGE_ACTIONS }).notNull(),
    status: text("status", { enum: TASK_STATUSES }).notNull().default("open"),
    assigneeUserId: uuid("assignee_user_id"),
    /** What was overdue when the task was raised (minor units) and for how long. */
    overdueAmount: bigint("overdue_amount", { mode: "bigint" }).notNull(),
    daysOverdue: integer("days_overdue").notNull(),
    oldestDueOn: date("oldest_due_on", { mode: "string" }).notNull(),
    /** The arrears included imported legacy arrears (the organization had switched that on). */
    includesImported: boolean("includes_imported").notNull().default(false),
    runId: uuid("run_id"),
    createdAt: stamp(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => [
    unique("collection_task_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "collection_task_run_fk", columns: [t.organizationId, t.runId], foreignColumns: [collectionRun.organizationId, collectionRun.id] }),
    uniqueIndex("collection_task_one_open").on(t.organizationId, t.accountId, t.stageKey).where(sql`${t.status} in ('open', 'in_progress')`),
    index("collection_task_status_idx").on(t.organizationId, t.status, t.createdAt),
    index("collection_task_account_idx").on(t.organizationId, t.accountId),
    index("collection_task_assignee_idx").on(t.organizationId, t.assigneeUserId).where(sql`${t.assigneeUserId} is not null`),
    check("collection_task_status_valid", oneOf(t.status, TASK_STATUSES)),
    check("collection_task_action_valid", oneOf(t.action, STAGE_ACTIONS)),
    check("collection_task_amounts", sql`${t.overdueAmount} > 0 and ${t.daysOverdue} >= 0`),
    check("collection_task_closed", sql`(${t.status} in ('done', 'cancelled')) = (${t.closedAt} is not null)`),
    tenantPolicy(t.organizationId),
  ],
);

export const collectionTaskEvent = collections.table(
  "collection_task_event",
  {
    /** Minted by the client, so a retry is the same event. */
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    taskId: uuid("task_id").notNull(),
    kind: text("kind", { enum: TASK_EVENT_KINDS }).notNull(),
    fromStatus: text("from_status", { enum: TASK_STATUSES }),
    toStatus: text("to_status", { enum: TASK_STATUSES }).notNull(),
    /** The assignee after this event (every event carries it, so the newest one is the answer). */
    assigneeUserId: uuid("assignee_user_id"),
    outcome: text("outcome", { enum: TASK_OUTCOMES }),
    note: text("note"),
    /** Null for the system. */
    actorUserId: uuid("actor_user_id"),
    source: text("source").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    unique("collection_task_event_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "collection_task_event_task_fk", columns: [t.organizationId, t.taskId], foreignColumns: [collectionTask.organizationId, collectionTask.id] }),
    index("collection_task_event_task_idx").on(t.organizationId, t.taskId, t.seq),
    check("collection_task_event_kind_valid", oneOf(t.kind, TASK_EVENT_KINDS)),
    check("collection_task_event_outcome_valid", sql`${t.outcome} is null or ${oneOf(t.outcome, TASK_OUTCOMES)}`),
    check(
      "collection_task_event_shape",
      sql`(case ${t.kind}
        when 'created' then ${t.fromStatus} is null and ${t.toStatus} = 'open'
        when 'assigned' then ${t.fromStatus} in ('open', 'in_progress') and ${t.toStatus} = ${t.fromStatus} and ${t.assigneeUserId} is not null
        when 'started' then ${t.fromStatus} = 'open' and ${t.toStatus} = 'in_progress'
        when 'noted' then ${t.fromStatus} in ('open', 'in_progress') and ${t.toStatus} = ${t.fromStatus} and ${t.note} is not null
        when 'completed' then ${t.fromStatus} in ('open', 'in_progress') and ${t.toStatus} = 'done' and ${t.outcome} is not null
        when 'cancelled' then ${t.fromStatus} in ('open', 'in_progress') and ${t.toStatus} = 'cancelled' and (${t.note} is not null or ${t.outcome} is not null)
        else false end)`,
    ),
    tenantPolicy(t.organizationId),
  ],
);

export const commitment = collections.table(
  "commitment",
  {
    /** Minted by the client, so a retry is the same commitment. */
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    accountId: uuid("account_id").notNull(),
    /** A key from the `collections.commitments` setting (single promise, installments, others). */
    kind: text("kind").notNull(),
    /** The promised total (minor units); the installments add up to it. */
    total: bigint("total", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    /** Payments received from this day count against the schedule. */
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    note: text("note"),
    createdByUserId: uuid("created_by_user_id"),
    source: text("source").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    unique("commitment_organization_id_id_unique").on(t.organizationId, t.id),
    index("commitment_account_idx").on(t.organizationId, t.accountId),
    check("commitment_total_positive", sql`${t.total} > 0`),
    check("commitment_kind_present", sql`length(btrim(${t.kind})) > 0`),
    tenantPolicy(t.organizationId),
  ],
);

export const commitmentInstallment = collections.table(
  "commitment_installment",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    commitmentId: uuid("commitment_id").notNull(),
    /** 1-based, in due order. */
    no: integer("no").notNull(),
    dueOn: date("due_on", { mode: "string" }).notNull(),
    amount: bigint("amount", { mode: "bigint" }).notNull(),
  },
  (t) => [
    unique("commitment_installment_no_unique").on(t.organizationId, t.commitmentId, t.no),
    foreignKey({ name: "commitment_installment_commitment_fk", columns: [t.organizationId, t.commitmentId], foreignColumns: [commitment.organizationId, commitment.id] }),
    check("commitment_installment_valid", sql`${t.no} >= 1 and ${t.amount} > 0`),
    tenantPolicy(t.organizationId),
  ],
);

export const commitmentEvent = collections.table(
  "commitment_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    commitmentId: uuid("commitment_id").notNull(),
    kind: text("kind", { enum: COMMITMENT_EVENT_KINDS }).notNull(),
    /** `defaulted`: the first installment that was missed. */
    installmentNo: integer("installment_no"),
    note: text("note"),
    /** Null for the system (the daily job). */
    actorUserId: uuid("actor_user_id"),
    source: text("source").notNull(),
    detail: jsonb("detail"),
    createdAt: stamp(),
  },
  (t) => [
    unique("commitment_event_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "commitment_event_commitment_fk", columns: [t.organizationId, t.commitmentId], foreignColumns: [commitment.organizationId, commitment.id] }),
    index("commitment_event_commitment_idx").on(t.organizationId, t.commitmentId, t.seq),
    uniqueIndex("commitment_event_created_once").on(t.organizationId, t.commitmentId).where(sql`${t.kind} = 'created'`),
    // One terminal event: defaulted, completed or cancelled, whichever comes first.
    uniqueIndex("commitment_event_terminal_once").on(t.organizationId, t.commitmentId).where(sql`${t.kind} <> 'created'`),
    check("commitment_event_kind_valid", oneOf(t.kind, COMMITMENT_EVENT_KINDS)),
    check("commitment_event_installment", sql`(${t.kind} = 'defaulted') = (${t.installmentNo} is not null)`),
    check("commitment_event_cancel_note", sql`${t.kind} <> 'cancelled' or ${t.note} is not null`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * D-03: a disconnection (from a list task) or reconnection asked of the field as a work order, or recorded by the
 * office when Work Orders is off. The link is insert-only except that it closes once (`closed_at` with its
 * `result`); at most one is open per account and kind, and a work order belongs to at most one. The work order
 * and account ids are opaque.
 */
export const serviceRequest = collections.table(
  "service_request",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    kind: text("kind", { enum: SERVICE_REQUEST_KINDS }).notNull(),
    mode: text("mode", { enum: SERVICE_REQUEST_MODES }).notNull(),
    accountId: uuid("account_id").notNull(),
    /** The disconnection-list task it came from; null for a reconnection or a request without one. */
    taskId: uuid("task_id"),
    workOrderId: uuid("work_order_id"),
    workOrderCode: text("work_order_code"),
    reason: text("reason"),
    requestedByUserId: uuid("requested_by_user_id").notNull(),
    createdAt: stamp(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    result: text("result", { enum: SERVICE_REQUEST_RESULTS }),
    resultNote: text("result_note"),
  },
  (t) => [
    unique("service_request_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "service_request_task_fk", columns: [t.organizationId, t.taskId], foreignColumns: [collectionTask.organizationId, collectionTask.id] }),
    uniqueIndex("service_request_one_open").on(t.organizationId, t.accountId, t.kind).where(sql`${t.closedAt} is null`),
    uniqueIndex("service_request_work_order_once").on(t.organizationId, t.workOrderId).where(sql`${t.workOrderId} is not null`),
    index("service_request_task_idx").on(t.organizationId, t.taskId).where(sql`${t.taskId} is not null`),
    index("service_request_account_idx").on(t.organizationId, t.accountId, t.createdAt),
    check("service_request_kind_valid", oneOf(t.kind, SERVICE_REQUEST_KINDS)),
    check("service_request_mode_valid", oneOf(t.mode, SERVICE_REQUEST_MODES)),
    check("service_request_result_valid", sql`${t.result} is null or ${t.result} in ('executed', 'held', 'not_executed', 'cancelled')`),
    check("service_request_closed", sql`(${t.closedAt} is null) = (${t.result} is null)`),
    check("service_request_work_order", sql`(${t.mode} = 'work_order') = (${t.workOrderId} is not null)`),
    check("service_request_office_reason", sql`${t.mode} <> 'office' or ${t.reason} is not null`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * A request to write off a balance or waive penalty charges (D-05): insert-only. The amount, reason and account are
 * fixed at the request; the K-05 approval (`approval_id`, opaque) decides it, and `write_off_event` records what
 * followed. Account, user and approval ids are opaque; the task is ours.
 */
export const writeOffRequest = collections.table(
  "write_off_request",
  {
    /** Client-minted: the same id again is a replay. */
    id: uuid("id").primaryKey(),
    organizationId: organizationId(),
    kind: text("kind", { enum: WRITE_OFF_KINDS }).notNull(),
    accountId: uuid("account_id").notNull(),
    amount: bigint("amount", { mode: "bigint" }).notNull(),
    reasonCode: text("reason_code").notNull(),
    note: text("note").notNull(),
    taskId: uuid("task_id"),
    approvalId: uuid("approval_id").notNull(),
    requestedByUserId: uuid("requested_by_user_id").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    unique("write_off_request_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "write_off_request_task_fk", columns: [t.organizationId, t.taskId], foreignColumns: [collectionTask.organizationId, collectionTask.id] }),
    uniqueIndex("write_off_request_approval_once").on(t.organizationId, t.approvalId),
    index("write_off_request_account_idx").on(t.organizationId, t.accountId, t.createdAt),
    check("write_off_request_kind_valid", oneOf(t.kind, WRITE_OFF_KINDS)),
    check("write_off_request_amount_positive", sql`${t.amount} > 0`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * The log of a write-off request (insert-only): requested, one decision (approved, rejected or cancelled), then posted
 * (once) or post_failed (any number of times, each raising a visible exception). The status is derived from it.
 */
export const writeOffEvent = collections.table(
  "write_off_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    requestId: uuid("request_id").notNull(),
    kind: text("kind", { enum: WRITE_OFF_EVENT_KINDS }).notNull(),
    /** Null = the system (an approval's outcome, a retry by the job). */
    actorUserId: uuid("actor_user_id"),
    note: text("note"),
    /** For posted: the credit note ids and the amount posted; for post_failed: the reason. */
    detail: jsonb("detail"),
    createdAt: stamp(),
  },
  (t) => [
    foreignKey({ name: "write_off_event_request_fk", columns: [t.organizationId, t.requestId], foreignColumns: [writeOffRequest.organizationId, writeOffRequest.id] }),
    uniqueIndex("write_off_event_one_decision").on(t.organizationId, t.requestId).where(sql`${t.kind} in ('approved', 'rejected', 'cancelled')`),
    uniqueIndex("write_off_event_one_requested").on(t.organizationId, t.requestId).where(sql`${t.kind} = 'requested'`),
    uniqueIndex("write_off_event_one_posted").on(t.organizationId, t.requestId).where(sql`${t.kind} = 'posted'`),
    index("write_off_event_request_idx").on(t.organizationId, t.requestId, t.createdAt),
    check("write_off_event_kind_valid", oneOf(t.kind, WRITE_OFF_EVENT_KINDS)),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * D-04: a dispute case about a bill or a period. `subject_key` (`bill:<document id>`, `period:<YYYY-MM>` or `account`)
 * makes one open case per account and subject. Only the working columns change; a trigger refuses a status change the
 * newest `dispute_event` does not describe, and a closed or cancelled case is final. The complaint, disagreement, bill,
 * work order and credit document ids are opaque (other modules own them).
 */
export const disputeCase = collections.table(
  "dispute_case",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    reference: text("reference").notNull(),
    accountId: uuid("account_id").notNull(),
    subjectKey: text("subject_key").notNull(),
    billDocumentId: uuid("bill_document_id"),
    billNumber: text("bill_number"),
    period: text("period"),
    summary: text("summary").notNull(),
    origin: text("origin", { enum: DISPUTE_ORIGINS }).notNull(),
    complaintId: uuid("complaint_id"),
    disagreementId: uuid("disagreement_id"),
    status: text("status", { enum: DISPUTE_STATUSES }).notNull().default("open"),
    outcome: text("outcome", { enum: DISPUTE_OUTCOMES }),
    rebateAmount: bigint("rebate_amount", { mode: "bigint" }),
    approvalId: uuid("approval_id"),
    creditDocumentId: uuid("credit_document_id"),
    creditNumber: text("credit_number"),
    workOrderId: uuid("work_order_id"),
    workOrderCode: text("work_order_code"),
    openedByUserId: uuid("opened_by_user_id").notNull(),
    createdAt: stamp(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => [
    unique("dispute_case_organization_id_id_unique").on(t.organizationId, t.id),
    unique("dispute_case_reference_unique").on(t.organizationId, t.reference),
    uniqueIndex("dispute_case_one_open").on(t.organizationId, t.accountId, t.subjectKey).where(sql`${t.closedAt} is null`),
    uniqueIndex("dispute_case_work_order_once").on(t.organizationId, t.workOrderId).where(sql`${t.workOrderId} is not null`),
    index("dispute_case_account_idx").on(t.organizationId, t.accountId, t.createdAt),
    check("dispute_case_status_valid", oneOf(t.status, DISPUTE_STATUSES)),
    check("dispute_case_origin_valid", oneOf(t.origin, DISPUTE_ORIGINS)),
    check("dispute_case_outcome_valid", sql`${t.outcome} is null or ${oneOf(t.outcome, DISPUTE_OUTCOMES)}`),
    check("dispute_case_closed", sql`(${t.closedAt} is null) = (${t.status} in ('open', 'pending_approval', 'approved'))`),
    check("dispute_case_outcome_on_close", sql`(${t.status} = 'closed') = (${t.outcome} is not null)`),
    check("dispute_case_rebate_nonnegative", sql`${t.rebateAmount} is null or ${t.rebateAmount} >= 0`),
    check("dispute_case_subject", sql`${t.subjectKey} = case when ${t.billDocumentId} is not null then 'bill:' || ${t.billDocumentId}::text when ${t.period} is not null then 'period:' || ${t.period} else 'account' end`),
    tenantPolicy(t.organizationId),
  ],
);

/** The insert-only log of a dispute case. `data` holds what the kind needs (the finding, the rebate proposal, the credit). */
export const disputeEvent = collections.table(
  "dispute_event",
  {
    /** Minted by the client or derived, so a retry is the same event. */
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    disputeId: uuid("dispute_id").notNull(),
    kind: text("kind", { enum: DISPUTE_EVENT_KINDS }).notNull(),
    fromStatus: text("from_status", { enum: DISPUTE_STATUSES }),
    toStatus: text("to_status", { enum: DISPUTE_STATUSES }).notNull(),
    note: text("note"),
    data: jsonb("data").notNull().default(sql`'{}'::jsonb`),
    /** Null for the system. */
    actorUserId: uuid("actor_user_id"),
    source: text("source").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    unique("dispute_event_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "dispute_event_dispute_fk", columns: [t.organizationId, t.disputeId], foreignColumns: [disputeCase.organizationId, disputeCase.id] }),
    index("dispute_event_dispute_idx").on(t.organizationId, t.disputeId, t.seq),
    check("dispute_event_kind_valid", oneOf(t.kind, DISPUTE_EVENT_KINDS)),
    check(
      "dispute_event_shape",
      sql`(case ${t.kind}
        when 'opened' then ${t.fromStatus} is null and ${t.toStatus} = 'open'
        when 'linked' then ${t.fromStatus} in ('open', 'pending_approval', 'approved') and ${t.toStatus} = ${t.fromStatus}
        when 'noted' then ${t.fromStatus} in ('open', 'pending_approval', 'approved') and ${t.toStatus} = ${t.fromStatus} and ${t.note} is not null
        when 'inspection_requested' then ${t.fromStatus} = 'open' and ${t.toStatus} = 'open'
        when 'finding_recorded' then ${t.fromStatus} in ('open', 'pending_approval', 'approved') and ${t.toStatus} = ${t.fromStatus}
        when 'rebate_proposed' then ${t.fromStatus} = 'open' and ${t.toStatus} = 'pending_approval'
        when 'rebate_rejected' then ${t.fromStatus} = 'pending_approval' and ${t.toStatus} = 'open'
        when 'rebate_approved' then ${t.fromStatus} = 'pending_approval' and ${t.toStatus} = 'approved'
        when 'rebate_failed' then ${t.fromStatus} = 'approved' and ${t.toStatus} = 'approved'
        when 'rebate_posted' then ${t.fromStatus} = 'approved' and ${t.toStatus} = 'closed'
        when 'closed' then ${t.fromStatus} = 'open' and ${t.toStatus} = 'closed'
        when 'cancelled' then ${t.fromStatus} = 'open' and ${t.toStatus} = 'cancelled' and ${t.note} is not null
        else false end)`,
    ),
    tenantPolicy(t.organizationId),
  ],
);
