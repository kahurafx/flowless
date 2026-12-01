import { daysBetween, FINAL_BILL_RECOMMENDATIONS, isBulkIssuable, todayIn, type FinalBillRecommendation } from "@flowless/shared-types";
import type { Tone } from "./billing-view";

/*
 * Pure helpers for the month-open review of disconnections and pending final bills (B-12): URL parsing, labels and
 * tones, the dial typed by the office, and the bulk-issue bookkeeping. The recommendation itself is the API's
 * (`finalBillRecommendation` in shared-types); the screen only shows it.
 */

export const REVIEW_STATUSES = ["pending", "issued", "skipped", "superseded", "unqueued"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export const REVIEW_STATUS_LABELS: Record<ReviewStatus, string> = {
  pending: "Waiting for the office",
  issued: "Issued from the list",
  skipped: "Skipped",
  superseded: "Superseded by reconnection",
  unqueued: "Never waited (billed at once or no final bill)",
};

export const REVIEW_REASONS = ["review_mode", "reading_blocked", "held_bill", "no_dial", "other"] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];
export const REVIEW_REASON_LABELS: Record<ReviewReason, string> = {
  review_mode: "Waits for review (timing setting)",
  reading_blocked: "Final reading refused",
  held_bill: "Bill held",
  no_dial: "No final dial",
  other: "Other",
};

export const RECOMMENDATION_TONES: Record<FinalBillRecommendation, Tone> = {
  ready: "success",
  needs_dial: "warning",
  check_reading: "warning",
  check_meter: "warning",
  check_payment: "warning",
  check_hold: "warning",
  needs_history: "warning",
  held_by_dispute: "destructive",
  reconnected_pending: "info",
  superseded: "secondary",
  skipped: "secondary",
  already_billed: "secondary",
  no_final_bill: "outline",
};

/** What the office should do next, in a sentence, for the detail panel. */
export const RECOMMENDATION_HELP: Record<FinalBillRecommendation, string> = {
  ready: "Nothing blocks this final bill. Issue it.",
  needs_dial: "The crew gave no final dial. Read it from the paperwork or the meter and enter it when you issue.",
  check_reading: "The final reading was refused or the customer disagrees with a reading. Check it, then issue with a corrected dial or skip.",
  check_meter: "The meter is still installed, or the meter records disagree. Check the meter before billing.",
  check_payment: "The customer says they paid. Check the payment claim before billing.",
  check_hold: "The bill was held when it was first tried. Read the reason, fix it, then issue or skip.",
  needs_history: "Billing finds no earlier reading to count the units from (no meter was installed at the disconnection, it has no initial or earlier reading, or Metering is not licensed), so it cannot price a final bill here. Skip it and bill the account another way.",
  held_by_dispute: "A dispute is open on this account. Settle it first.",
  reconnected_pending: "The account was reconnected after this disconnection, but this item is from an earlier period. Issue or skip it.",
  superseded: "The account was reconnected in the same period, so the regular cycle bills the month in full.",
  skipped: "This final bill was skipped. An account that is terminated still needs a final bill.",
  already_billed: "A final bill exists.",
  no_final_bill: "No final bill and no pending item exist for this disconnection (applied from a field job or by the office). It cannot be issued from this list.",
};

export const isRecommendation = (value: string | undefined): value is FinalBillRecommendation => !!value && (FINAL_BILL_RECOMMENDATIONS as readonly string[]).includes(value);

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The month before `today` ("2026-11-15" gives "2026-10"): month-open review looks at last month's disconnections. */
export function previousPeriod(today: string): string {
  const [y, m] = today.split("-").map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** The period in the URL, else last month. A bad value falls back too. */
export const periodOf = (raw: string | undefined, today: string): string => (raw && PERIOD.test(raw) ? raw : previousPeriod(today));
export const statusOf = (raw: string | undefined): ReviewStatus | undefined => REVIEW_STATUSES.find((s) => s === raw);
export const reasonOf = (raw: string | undefined): ReviewReason | undefined => REVIEW_REASONS.find((s) => s === raw);

export type DialInput = { ok: true; dial: number | null } | { ok: false; message: string };

/** The dial the office typed: empty keeps the one the crew read, otherwise a whole number of zero or more. */
export function parseDial(text: string): DialInput {
  const t = text.trim();
  if (t === "") return { ok: true, dial: null };
  if (!/^\d{1,10}$/.test(t)) return { ok: false, message: "The dial is a whole number, such as 01234" };
  return { ok: true, dial: Number(t) };
}

/** Rows the bulk action may issue: ready, and still waiting in the queue. */
export function bulkTargets<T extends { recommendation: FinalBillRecommendation; pending: { id: string; status: string } | null }>(rows: readonly T[]): T[] {
  return rows.filter((r) => isBulkIssuable(r.recommendation) && r.pending?.status === "pending");
}

/** A row can be issued or skipped by hand while its queue item still waits. */
export const canIssue = (row: { pending: { status: string } | null; recommendation: FinalBillRecommendation }): boolean =>
  row.pending?.status === "pending" && row.recommendation !== "needs_history";

export const canAct = (row: { pending: { status: string } | null }): boolean => row.pending?.status === "pending";

export interface BulkItem {
  id: string;
  label: string;
  outcome: "issued" | "replayed" | "not_billed" | "failed";
  message?: string | undefined;
}

export function summarizeBulk(items: readonly BulkItem[]): string {
  const issued = items.filter((i) => i.outcome === "issued").length;
  const replayed = items.filter((i) => i.outcome === "replayed").length;
  const failed = items.filter((i) => i.outcome === "failed").length;
  const notBilled = items.filter((i) => i.outcome === "not_billed").length;
  const parts = [`${issued} issued`];
  if (replayed) parts.push(`${replayed} already issued`);
  if (notBilled) parts.push(`${notBilled} not billed (closed as skipped)`);
  if (failed) parts.push(`${failed} failed`);
  return parts.join(", ");
}

/** How long a pending item has waited, in calendar days of the organization (NF-33), for the age column. */
export function waitedLabel(raisedAt: Date, now: Date, timeZone: string): string {
  const days = Math.max(0, daysBetween(todayIn(timeZone, raisedAt), todayIn(timeZone, now)));
  return `${days} day${days === 1 ? "" : "s"}`;
}

/** The URL of the review for a period and filters (empty values leave a parameter out). */
export function reviewHref(params: { period?: string | undefined; status?: string | undefined; reason?: string | undefined; recommendation?: string | undefined; cursor?: string | undefined }): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  const s = q.toString();
  return `/collections/final-bills${s ? `?${s}` : ""}`;
}
