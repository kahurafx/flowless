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
export const TASK_OUTCOMES = ["paid", "promised", "unreachable", "refused", "disputed", "no_action", "cleared", "superseded", "other"] as const;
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
