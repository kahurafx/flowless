/*
 * The month-open review of disconnections and pending final bills (B-12): what the office should do with each
 * disconnection. Pure, shared by the API (which computes it) and the web (labels and the "ready" bulk selection).
 */

export const FINAL_BILL_RECOMMENDATIONS = [
  "ready",
  "needs_dial",
  "check_reading",
  "check_meter",
  "check_payment",
  "check_hold",
  "needs_history",
  "held_by_dispute",
  "reconnected_pending",
  "superseded",
  "skipped",
  "already_billed",
  "no_final_bill",
] as const;
export type FinalBillRecommendation = (typeof FINAL_BILL_RECOMMENDATIONS)[number];

export const FINAL_BILL_RECOMMENDATION_LABELS: Record<FinalBillRecommendation, string> = {
  ready: "Ready to issue",
  needs_dial: "Needs a dial",
  check_reading: "Check the reading",
  check_meter: "Check the meter",
  check_payment: "Check the payment claim",
  check_hold: "Check why the bill was held",
  needs_history: "No reading history: cannot be priced here",
  held_by_dispute: "Held by a dispute",
  reconnected_pending: "Reconnected: issue or skip",
  superseded: "Superseded by reconnection",
  skipped: "Skipped",
  already_billed: "Already billed",
  no_final_bill: "No final bill on file",
};

export type ReviewPendingStatus = "pending" | "issued" | "skipped" | "superseded";
export type ReviewReadingStatus = "accepted" | "blocked" | "none";

export interface FinalBillReviewFacts {
  /** The queue item's state; null when the disconnection never waited in the queue. */
  pendingStatus: ReviewPendingStatus | null;
  pendingReason: "review_mode" | "reading_blocked" | "held_bill" | "no_dial" | "other" | null;
  /** A live (not reversed) final bill exists for the disconnection. */
  billed: boolean;
  /** The final dial is known (queue item or bill). */
  hasDial: boolean;
  readingStatus: ReviewReadingStatus;
  openDispute: boolean;
  openDisagreement: boolean;
  pendingClaim: boolean;
  /** The account was reconnected after this disconnection. */
  reconnected: boolean;
  /** An open meter-consistency exception at the service point (meter still installed, or records disagree). */
  meterConsistencyOpen: boolean;
  /**
   * Billing can read the account's reading history (Metering is licensed, a customer meter was installed at the
   * service point, and it has an earlier reading or at least its initial one). Without it, issuing from the list can only set a baseline and closes the item with no bill.
   */
  historyAvailable: boolean;
}

/**
 * The first rule that applies wins, from "nothing left to do" down to "ready":
 * billed, superseded, skipped, a "no final bill" row nothing can issue, reconnected while pending, dispute,
 * missing dial, reading problem (blocked or disagreement), payment claim, meter, held bill, ready.
 */
export function finalBillRecommendation(f: FinalBillReviewFacts): FinalBillRecommendation {
  if (f.pendingStatus === "issued" || f.billed) return "already_billed";
  if (f.pendingStatus === "superseded") return "superseded";
  if (f.pendingStatus === "skipped") return "skipped";
  if (f.pendingStatus === null) return "no_final_bill";
  if (f.reconnected) return "reconnected_pending";
  if (f.openDispute) return "held_by_dispute";
  if (f.pendingReason === "no_dial" || !f.hasDial) return "needs_dial";
  if (f.readingStatus === "blocked" || f.pendingReason === "reading_blocked" || f.openDisagreement) return "check_reading";
  if (f.pendingClaim) return "check_payment";
  if (f.meterConsistencyOpen) return "check_meter";
  if (f.pendingReason === "held_bill" || f.pendingReason === "other") return "check_hold";
  // Billing reads the history through Metering (routine readings, else the meter's initial reading); with none, the issue would only set a baseline and close the item with no bill.
  if (!f.historyAvailable) return "needs_history";
  return "ready";
}

/** The recommendations whose row can be issued at once by the bulk action. */
export const isBulkIssuable = (r: FinalBillRecommendation) => r === "ready";
