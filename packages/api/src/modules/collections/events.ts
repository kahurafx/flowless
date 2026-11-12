import { COMMITMENT_STATUSES, DISPUTE_ORIGINS, DISPUTE_OUTCOMES, STAGE_ACTIONS, TASK_EVENT_KINDS, TASK_STATUSES } from "@flowless/shared-types";
import { z } from "zod";
import { defineEvent } from "../../kernel/events";

/*
 * What Collections publishes on the kernel outbox (K-09), versioned (NF-32). Money is a decimal string of minor
 * units. Work Orders (D-03, Phase 10 N5) consumes `task_created` where `action` is `disconnection_list`;
 * Finance and the portal read the commitment events.
 */

/** A stage raised a task for an account (D-01). */
export const taskCreated = defineEvent(
  "collections.task_created",
  z.object({
    taskId: z.uuid(),
    accountId: z.uuid(),
    stageKey: z.string(),
    stageName: z.string(),
    action: z.enum(STAGE_ACTIONS),
    overdueAmount: z.string().regex(/^\d+$/),
    daysOverdue: z.number().int(),
    includesImported: z.boolean(),
  }),
);

/** A task moved (started, completed, cancelled) or changed hands. */
export const taskChanged = defineEvent(
  "collections.task_changed",
  z.object({
    taskId: z.uuid(),
    accountId: z.uuid(),
    stageKey: z.string(),
    action: z.enum(STAGE_ACTIONS),
    kind: z.enum(TASK_EVENT_KINDS),
    status: z.enum(TASK_STATUSES),
    assigneeUserId: z.uuid().nullable(),
    outcome: z.string().nullable(),
  }),
);

export const commitmentCreated = defineEvent(
  "collections.commitment_created",
  z.object({ commitmentId: z.uuid(), accountId: z.uuid(), kind: z.string(), total: z.string().regex(/^\d+$/), installments: z.number().int() }),
);

/** The daily job found an installment unpaid past its grace: the commitment is defaulted (D-02). */
export const commitmentDefaulted = defineEvent(
  "collections.commitment_defaulted",
  z.object({ commitmentId: z.uuid(), accountId: z.uuid(), installmentNo: z.number().int(), paid: z.string().regex(/^\d+$/), total: z.string().regex(/^\d+$/) }),
);

/** Fully paid, or cancelled by staff. */
export const commitmentClosed = defineEvent(
  "collections.commitment_closed",
  z.object({ commitmentId: z.uuid(), accountId: z.uuid(), status: z.enum(COMMITMENT_STATUSES) }),
);

/** A dispute case was opened (D-04) by staff, from a portal complaint or from a reading disagreement. */
export const disputeOpened = defineEvent(
  "collections.dispute_opened",
  z.object({ disputeId: z.uuid(), reference: z.string(), accountId: z.uuid(), billDocumentId: z.uuid().nullable(), period: z.string().nullable(), origin: z.enum(DISPUTE_ORIGINS) }),
);

/** The outcome was decided: a rejection by staff, or a rebate through its final approval (not yet posted). */
export const disputeDecided = defineEvent(
  "collections.dispute_decided",
  z.object({ disputeId: z.uuid(), reference: z.string(), accountId: z.uuid(), outcome: z.enum(DISPUTE_OUTCOMES), rebateAmount: z.string().regex(/^\d+$/) }),
);

/** The case ended: closed (with its outcome, and the credit note if there was a rebate) or cancelled by staff. */
export const disputeClosed = defineEvent(
  "collections.dispute_closed",
  z.object({
    disputeId: z.uuid(),
    reference: z.string(),
    accountId: z.uuid(),
    status: z.enum(["closed", "cancelled"]),
    outcome: z.enum(DISPUTE_OUTCOMES).nullable(),
    rebateAmount: z.string().regex(/^\d+$/).nullable(),
    creditDocumentId: z.uuid().nullable(),
  }),
);
