import { parseAmount } from "./money-input";

/*
 * Revenue-protection cases (B-19): labels and the back-billing form. Pure; the procedures
 * decide (the look-back limit, the approval and its exact amount).
 */

export const CASE_KINDS = ["illegal_consumption", "terminated_but_consuming", "unbilled_account", "back_billing"] as const;
export type CaseKind = (typeof CASE_KINDS)[number];
export const CASE_DECISIONS = ["no_action", "false_positive", "back_billed", "penalty_applied", "referred"] as const;
export type CaseDecision = (typeof CASE_DECISIONS)[number];

export const CASE_KIND_LABELS: Record<CaseKind, string> = {
  illegal_consumption: "Illegal consumption",
  terminated_but_consuming: "Terminated but consuming",
  unbilled_account: "Unbilled account",
  back_billing: "Back-billing",
};

export const CASE_DECISION_LABELS: Record<CaseDecision, string> = {
  no_action: "No action",
  false_positive: "False positive",
  back_billed: "Back-billed",
  penalty_applied: "Penalty applied (recorded only)",
  referred: "Referred on",
};

export const CASE_EVENT_LABELS: Record<string, string> = { opened: "Opened", evidence: "Evidence added", resolved: "Resolved" };

/*
 * Assessed units (R-02): the volume the office puts on an illegal-consumption or terminated-but-consuming case, kept in the
 * `data` of the opening or an evidence event as `assessedUnits` (the newest wins). NRW's unauthorised-consumption component
 * counts it only when EVERY case of the DMA has one, so recording it matters; a case without it is counted, not measured.
 */
export const ASSESSED_UNIT_KINDS: readonly string[] = ["illegal_consumption", "terminated_but_consuming"];
export const takesAssessedUnits = (kind: string) => ASSESSED_UNIT_KINDS.includes(kind);

export type AssessedUnits = { ok: true; value: number | null } | { ok: false; problem: string };

/** Typed cubic metres: empty means none given; otherwise a plain non-negative number with at most three decimals (the balance keeps thousandths). */
export function parseAssessedUnits(text: string): AssessedUnits {
  const t = text.trim();
  if (t === "") return { ok: true, value: null };
  if (!/^\d{1,9}(\.\d{1,3})?$/.test(t)) return { ok: false, problem: "Enter the assessed units as a number of cubic metres, with at most three decimals, like 42.5" };
  return { ok: true, value: Number(t) };
}

/** The assessed units an event carries (a number or numeric text), or null. */
export function assessedUnitsOf(data: unknown): number | null {
  if (typeof data !== "object" || data === null || !("assessedUnits" in data)) return null;
  const v = (data as { assessedUnits: unknown }).assessedUnits;
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export interface BackBillRow {
  description: string;
  amount: string;
  serviceFrom: string;
  serviceTo: string;
}
export const emptyBackBillRow: BackBillRow = { description: "", amount: "", serviceFrom: "", serviceTo: "" };

export type BackBillResult = { ok: true; lines: { description: string; amount: bigint; serviceFrom: string; serviceTo: string }[]; total: bigint } | { ok: false; problems: string[] };

/** The lines as the API takes them, with their total (which the approval must match exactly). */
export function backBillLines(rows: readonly BackBillRow[], currency: string): BackBillResult {
  const problems: string[] = [];
  const lines = rows.map((r, i) => {
    const n = i + 1;
    const amount = parseAmount(r.amount, currency);
    if (!r.description.trim()) problems.push(`Line ${n}: say what it is for`);
    if (amount === null) problems.push(`Line ${n}: enter an amount like 1250.00`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.serviceFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(r.serviceTo)) problems.push(`Line ${n}: choose the service dates`);
    else if (r.serviceTo < r.serviceFrom) problems.push(`Line ${n}: the service span ends before it starts`);
    return { description: r.description.trim(), amount: amount ?? 0n, serviceFrom: r.serviceFrom, serviceTo: r.serviceTo };
  });
  if (lines.length === 0) problems.push("Add at least one line");
  if (problems.length) return { ok: false, problems };
  return { ok: true, lines, total: lines.reduce((s, l) => s + l.amount, 0n) };
}
