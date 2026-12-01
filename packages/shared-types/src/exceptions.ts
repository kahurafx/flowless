import { daysBetween, todayIn } from "./dating";
import type { ModuleKey } from "./modules";

/**
 * Exception queues, the main operational UI (X-02), plus background failures (NF-24).
 * A module adds its types here when it ships; the kernel raises the failure types.
 */
export const EXCEPTION_TYPES = [
  "UNBILLED_ACCOUNT",
  "READING_EXCEPTION",
  // M-04, M-05: a reading a person entered without a photo of the meter, while the organization requires one. Never holds billing.
  "READING_PHOTO_MISSING",
  "UNMATCHED_PAYMENT",
  "UNDELIVERED_MESSAGE",
  "STALE_ACTIVATION",
  "STUCK_COMMITMENT",
  "NO_BASELINE",
  "JOB_FAILURE",
  "EVENT_FAILURE",
  "APPROVAL_OVERDUE",
  "WORK_ORDER_OVERDUE",
  "ACCOUNT_NOT_ACTIVE_WITH_METER",
  "DATA_QUALITY",
  "CORRECTION_NEEDED",
  "REVENUE_CASE",
  "FINAL_BILL_PENDING",
  "WEBHOOK_FAILURE",
  // P-08 daily reconciliation (Payments).
  "MISSED_CALLBACK",
  "MISSING_AT_PROVIDER",
  "AMOUNT_MISMATCH",
  "DUPLICATE_PAYMENT",
  "PROVIDER_FEES",
  "LEDGER_PAYMENT_MISMATCH",
  // N-05 SMS wallet (Communications).
  "WALLET_VARIANCE",
  "WALLET_LOW_BALANCE",
  // Q-02 data migration: an import stage, validation or commit that failed or left rows behind.
  "IMPORT_FAILURE",
  // Phase 9 P4: a customer's reading that disagrees with the meter reader's (M-03, M-11), and a customer complaint waiting for staff (U-01).
  "READING_DISAGREEMENT",
  "COMPLAINT_OPEN",
  // I-01 Inventory: an item at or below its reorder level.
  "LOW_STOCK",
  // I-02, I-03: a meter job whose result could not be applied, and the nightly consistency check.
  "METER_JOB_NOT_APPLIED",
  "METER_CONSISTENCY",
  // I-05: a material consumed on a job could not be charged to the customer.
  "MATERIAL_CHARGE_FAILED",
  "SERVICE_JOB_NOT_APPLIED",
  "DISCONNECTION_NOT_EXECUTED",
  // D-05: an approved write-off or penalty waiver that Billing could not post.
  "WRITE_OFF_NOT_POSTED",
  // D-04: an approved dispute rebate could not be posted to Billing as a credit.
  "DISPUTE_REBATE_FAILED",
  // M-12: a reading job the bulk meter schedule asks for could not be raised.
  "BULK_READING_JOB_NOT_RAISED",
  // R-01 NRW: a DMA's water balance cannot be trusted or is not being measured.
  "NRW_BULK_READING_MISSING",
  "NRW_NEGATIVE_BALANCE",
  "NRW_NO_BULK_METER",
  "NRW_LOW_COVERAGE",
  "NRW_NEGATIVE_REAL_LOSS",
] as const;
export type ExceptionType = (typeof EXCEPTION_TYPES)[number];

export const EXCEPTION_STATUSES = ["open", "in_progress", "resolved"] as const;
export type ExceptionStatus = (typeof EXCEPTION_STATUSES)[number];

export const EXCEPTION_SUBJECT_KINDS = ["account", "payment", "message", "job", "event", "approval", "work_order", "reading", "meter", "webhook", "import_batch", "complaint", "item", "dispute", "dma", "member", "setting"] as const;
export type ExceptionSubjectKind = (typeof EXCEPTION_SUBJECT_KINDS)[number];

export interface ExceptionItem {
  id: string;
  type: ExceptionType;
  /** The module that raised it; "kernel" for job runner failures. */
  source: ModuleKey | "kernel";
  title: string;
  detail: string;
  /** What the exception is about, for linking (account number, payment reference, ...). */
  subject: { kind: ExceptionSubjectKind; ref: string };
  /** Every exception has an owner (NF-24); null only while unassigned in a team queue. */
  owner: { id: string; name: string } | null;
  raisedAt: Date;
  status: ExceptionStatus;
  /** How many times the same problem was raised while this stayed open. */
  occurrences: number;
  /** Background failures can be retried from the queue. */
  retryable: boolean;
  /** Fixture data shown until the raising module exists (UI track). */
  demo?: boolean;
}

export type AgeBucket = "fresh" | "ageing" | "overdue";

/** Per-organization thresholds in days (configuration, not code: NF-32). */
export interface AgeThresholds {
  ageingAfterDays: number;
  overdueAfterDays: number;
}

export const DEFAULT_AGE_THRESHOLDS: AgeThresholds = { ageingAfterDays: 2, overdueAfterDays: 7 };

/**
 * Age is derived from `raisedAt` at read time, never stored. It counts calendar days in the organization's
 * time zone (NF-33): 0 is raised today, 1 yesterday, however many hours have passed. `exceptions.summary`
 * and the exception report count the same way in SQL.
 */
export function exceptionAge(
  raisedAt: Date,
  now: Date,
  timeZone: string,
  thresholds: AgeThresholds = DEFAULT_AGE_THRESHOLDS,
): { days: number; bucket: AgeBucket } {
  const days = Math.max(0, daysBetween(todayIn(timeZone, raisedAt), todayIn(timeZone, now)));
  const bucket: AgeBucket =
    days >= thresholds.overdueAfterDays ? "overdue" : days >= thresholds.ageingAfterDays ? "ageing" : "fresh";
  return { days, bucket };
}
