/**
 * Dispute vocabulary (D-04, Phase 10 N6): a dispute case about a bill or a period, its inspection, finding and
 * rebate. The case status is guarded by its event log, like a collector task.
 */

/** open: being looked into; pending_approval: a rebate waits for its K-05 levels; approved: approved, credit not yet posted; closed/cancelled are final. */
export const DISPUTE_STATUSES = ["open", "pending_approval", "approved", "closed", "cancelled"] as const;
export type DisputeStatus = (typeof DISPUTE_STATUSES)[number];
export const OPEN_DISPUTE_STATUSES = ["open", "pending_approval", "approved"] as const satisfies readonly DisputeStatus[];

export const DISPUTE_EVENT_KINDS = [
  "opened",
  "linked",
  "noted",
  "inspection_requested",
  "finding_recorded",
  "rebate_proposed",
  "rebate_rejected",
  "rebate_approved",
  "rebate_failed",
  "rebate_posted",
  "closed",
  "cancelled",
] as const;
export type DisputeEventKind = (typeof DISPUTE_EVENT_KINDS)[number];

/** How the dispute was decided. */
export const DISPUTE_OUTCOMES = ["upheld", "partly", "rejected"] as const;
export type DisputeOutcome = (typeof DISPUTE_OUTCOMES)[number];

/** Where the case came from. */
export const DISPUTE_ORIGINS = ["staff", "complaint", "reading_disagreement"] as const;
export type DisputeOrigin = (typeof DISPUTE_ORIGINS)[number];

export const REBATE_KINDS = ["amount", "percent"] as const;
export type RebateKind = (typeof REBATE_KINDS)[number];
