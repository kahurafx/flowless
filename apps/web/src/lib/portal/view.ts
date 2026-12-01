import type { Key } from "./i18n";

/*
 * Words for statuses the portal names. Each maps to a dictionary key and a tone; a status the API adds later
 * falls back to the neutral tone with the API's own wording, so nothing is ever shown blank.
 */

export type Tone = "good" | "warn" | "bad" | "wait" | "neutral";

export const BILL_STATUS: Record<string, { key: Key; tone: Tone }> = {
  paid: { key: "bills.status.paid", tone: "good" },
  unpaid: { key: "bills.status.unpaid", tone: "wait" },
  partly_paid: { key: "bills.status.partly_paid", tone: "wait" },
  overdue: { key: "bills.status.overdue", tone: "bad" },
  credit: { key: "bills.status.credit", tone: "good" },
  voided: { key: "bills.status.voided", tone: "neutral" },
};

export const PAYMENT_STATUS: Record<string, { key: Key; tone: Tone }> = {
  in_progress: { key: "payments.status.in_progress", tone: "wait" },
  received: { key: "payments.status.received", tone: "good" },
  failed: { key: "payments.status.failed", tone: "bad" },
  reversed: { key: "payments.status.reversed", tone: "neutral" },
};

export const READING_STATUS: Record<string, { key: Key; tone: Tone }> = {
  received: { key: "readings.status.received", tone: "wait" },
  under_review: { key: "readings.status.under_review", tone: "wait" },
  accepted: { key: "readings.status.accepted", tone: "good" },
  reviewed: { key: "readings.status.reviewed", tone: "good" },
};

export const COMPLAINT_STATUS: Record<string, { key: Key; tone: Tone }> = {
  open: { key: "complaints.status.open", tone: "wait" },
  in_progress: { key: "complaints.status.in_progress", tone: "wait" },
  resolved: { key: "complaints.status.resolved", tone: "good" },
  closed: { key: "complaints.status.closed", tone: "neutral" },
};

export const BILL_KIND: Record<string, Key> = { invoice: "bills.kind.invoice", credit_note: "bills.kind.credit_note", debit_note: "bills.kind.debit_note" };

/** The first of the next/previous page offsets for a list that returns `pageSize` rows when there may be more. */
export const hasMore = (count: number, pageSize: number): boolean => count >= pageSize;

/** A positive integer from a query string, else the fallback. */
export function intParam(value: string | string[] | undefined, fallback: number): number {
  const n = typeof value === "string" && /^\d{1,6}$/.test(value) ? Number(value) : fallback;
  return n;
}

/** A single string value of a query parameter. */
export const oneParam = (value: string | string[] | undefined): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const uuidParam = (value: string | string[] | undefined): string | undefined => {
  const one = oneParam(value);
  return one && UUID.test(one) ? one : undefined;
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const dateParam = (value: string | string[] | undefined): string | undefined => {
  const one = oneParam(value);
  // The database has no year zero.
  if (!one || !DATE.test(one) || one.startsWith("0000")) return undefined;
  const parsed = new Date(`${one}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === one ? one : undefined;
};
