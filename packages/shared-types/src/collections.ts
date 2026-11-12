/**
 * Collections vocabulary (D-01, D-02): stage actions, collector tasks, commitments and the reasons an
 * account is kept off a disconnection list. Shared by the schema (check constraints), the API and,
 * later, the web screens.
 */

/** What a stage does when an account reaches it. */
export const STAGE_ACTIONS = ["reminder", "final_notice", "disconnection_list", "collector_task"] as const;
export type StageAction = (typeof STAGE_ACTIONS)[number];

/** The current state of a collector task; derived from its event log and checked against it by the database. */
export const TASK_STATUSES = ["open", "in_progress", "done", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const OPEN_TASK_STATUSES = ["open", "in_progress"] as const satisfies readonly TaskStatus[];

export const TASK_EVENT_KINDS = ["created", "assigned", "started", "noted", "completed", "cancelled"] as const;
export type TaskEventKind = (typeof TASK_EVENT_KINDS)[number];

/** What came of a collector's visit or call. `cleared` and `superseded` are the system's closing reasons. */
export const TASK_OUTCOMES = ["paid", "promised", "unreachable", "refused", "disputed", "no_action", "cleared", "superseded", "disconnected", "other"] as const;
export type TaskOutcome = (typeof TASK_OUTCOMES)[number];

/** A commitment's history; its status is derived from it, never stored. */
export const COMMITMENT_EVENT_KINDS = ["created", "defaulted", "completed", "cancelled"] as const;
export type CommitmentEventKind = (typeof COMMITMENT_EVENT_KINDS)[number];

/** Derived: `active` (in good standing or not, see `goodStanding`), `defaulted`, `completed`, `cancelled`. */
export const COMMITMENT_STATUSES = ["active", "defaulted", "completed", "cancelled"] as const;
export type CommitmentStatus = (typeof COMMITMENT_STATUSES)[number];

/** Why an account is not on the disconnection list (D-02). */
export const EXCLUSION_REASONS = ["commitment_in_good_standing", "open_dispute", "open_reading_disagreement", "pending_payment_claim"] as const;
export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

export const EVALUATION_TRIGGERS = ["schedule", "manual"] as const;
export type EvaluationTrigger = (typeof EVALUATION_TRIGGERS)[number];

/** D-03: a disconnection or reconnection asked of the field (a work order) or recorded by the office. */
export const SERVICE_REQUEST_KINDS = ["disconnection", "reconnection"] as const;
export type ServiceRequestKind = (typeof SERVICE_REQUEST_KINDS)[number];
export const SERVICE_REQUEST_MODES = ["work_order", "office"] as const;
/** How a request ended: carried out, held back by a fresh exclusion or payment, not carried out in the field, or withdrawn. */
export const SERVICE_REQUEST_RESULTS = ["executed", "held", "not_executed", "cancelled"] as const;
export type ServiceRequestResult = (typeof SERVICE_REQUEST_RESULTS)[number];

/** D-05: a write-off clears a balance as bad debt; a penalty waiver credits penalty charges only. */
export const WRITE_OFF_KINDS = ["write_off", "penalty_waiver"] as const;
export type WriteOffKind = (typeof WRITE_OFF_KINDS)[number];

/** The log of a write-off or waiver request; its status is derived from it, never stored. */
export const WRITE_OFF_EVENT_KINDS = ["requested", "approved", "rejected", "cancelled", "posted", "post_failed"] as const;
export type WriteOffEventKind = (typeof WRITE_OFF_EVENT_KINDS)[number];

/** Derived: `pending` (asked, not decided), `rejected`, `cancelled`, `approved` (decided, not posted yet or failed), `posted`. */
export const WRITE_OFF_STATUSES = ["pending", "approved", "rejected", "cancelled", "posted"] as const;
export type WriteOffStatus = (typeof WRITE_OFF_STATUSES)[number];

/** D-06: default ageing buckets (days past due); the organization changes them in `collections.ageing`. */
export const DEFAULT_AGEING_BUCKETS = [
  { key: "current", label: "Current", fromDays: null, toDays: 0 },
  { key: "d1_30", label: "1-30", fromDays: 1, toDays: 30 },
  { key: "d31_60", label: "31-60", fromDays: 31, toDays: 60 },
  { key: "d61_90", label: "61-90", fromDays: 61, toDays: 90 },
  { key: "d90_plus", label: "90+", fromDays: 91, toDays: null },
] as const;
