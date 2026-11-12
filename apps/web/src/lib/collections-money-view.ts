import {
  AGEING_DIMENSIONS,
  currencyExponent as currencyExponentOf,
  type AgeingDimension,
  type DisputeEventKind,
  type DisputeOutcome,
  type DisputeStatus,
  type WriteOffKind,
  type WriteOffStatus,
} from "@flowless/shared-types";
import { parseAmount } from "./money-input";
import type { Tone } from "./payments-view";

/*
 * The pure part of the Disputes, write-off, penalty waiver and debtor ageing screens (Phase 10 N8c: D-04, D-05,
 * D-06): labels, tones, what a case allows next, the rebate and request inputs, and the settings forms. No I/O; the
 * API stays the authority and validates again.
 */

/* ---------- disputes (D-04) ---------- */

export const DISPUTE_STATUS_LABELS: Record<DisputeStatus, string> = {
  open: "Open",
  pending_approval: "Rebate awaiting approval",
  approved: "Approved, credit not posted",
  closed: "Closed",
  cancelled: "Cancelled",
};
export const DISPUTE_STATUS_TONES: Record<DisputeStatus, Tone> = { open: "info", pending_approval: "warning", approved: "warning", closed: "success", cancelled: "outline" };

export const DISPUTE_OUTCOME_LABELS: Record<DisputeOutcome, string> = { upheld: "Upheld", partly: "Partly upheld", rejected: "Rejected" };

export const DISPUTE_EVENT_LABELS: Record<DisputeEventKind, string> = {
  opened: "Opened",
  linked: "Linked to a complaint or disagreement",
  noted: "Note",
  inspection_requested: "Inspection requested",
  finding_recorded: "Finding recorded",
  rebate_proposed: "Rebate proposed for approval",
  rebate_rejected: "Rebate not approved, case reopened",
  rebate_approved: "Rebate approved",
  rebate_failed: "Credit note could not be posted",
  rebate_posted: "Credit note posted",
  closed: "Closed",
  cancelled: "Cancelled",
};

export const DISPUTE_ORIGIN_LABELS: Record<string, string> = { staff: "Opened by staff", complaint: "From a portal complaint", reading_disagreement: "From a reading disagreement" };

/** The reason codes of the rebate approval (K-05), mirrored from the API's approval definition `collections.dispute_rebate`. */
export const REBATE_REASONS: readonly { value: string; label: string }[] = [
  { value: "BILLING_ERROR", label: "Billing error" },
  { value: "METER_FAULT", label: "Faulty meter" },
  { value: "LEAK_ALLOWANCE", label: "Leak allowance" },
  { value: "SERVICE_FAILURE", label: "Service failure" },
  { value: "GOODWILL", label: "Goodwill" },
  { value: "OTHER", label: "Other (explain in the note)" },
];

export const METER_CONDITIONS: readonly { value: string; label: string }[] = [
  { value: "not_inspected", label: "Not inspected" },
  { value: "working", label: "Working" },
  { value: "faulty", label: "Faulty" },
  { value: "missing", label: "Missing" },
];
export const meterConditionLabel = (value: unknown): string => METER_CONDITIONS.find((c) => c.value === value)?.label ?? String(value ?? "");

export interface DisputeAllowed {
  /** Decide the outcome: only an open case, and not while an inspection is out. */
  decide: boolean;
  cancel: boolean;
  link: boolean;
  note: boolean;
  requestInspection: boolean;
  recordFinding: boolean;
  retryRebate: boolean;
}

/** Wayfinding that mirrors the API's rules for what is offered next; the procedure decides. */
export function disputeAllowed(d: { status: DisputeStatus; workOrderId: string | null; inspectionPending: boolean; hasFailure: boolean }): DisputeAllowed {
  const open = d.status === "open";
  const live = d.status === "open" || d.status === "pending_approval" || d.status === "approved";
  return {
    decide: open && !d.inspectionPending,
    cancel: open,
    link: open,
    note: live,
    requestInspection: open && !d.inspectionPending,
    recordFinding: live,
    retryRebate: d.status === "approved" && d.hasFailure,
  };
}

/** The latest rebate failure reason on the log, if the newest rebate step is a failure. */
export function lastRebateFailure(events: readonly { kind: string; note: string | null }[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.kind === "rebate_failed") return e.note ?? "The credit note could not be posted";
    if (e.kind === "rebate_posted" || e.kind === "rebate_approved") return null;
  }
  return null;
}

export interface FindingView {
  source: "office" | "work_order";
  finding: string;
  meterCondition: string | null;
  meterReading: string | null;
  evidence: string | null;
  workOrderId: string | null;
  workOrderCode: string | null;
}

const textOf = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

/** A `finding_recorded` event's data as lines to show, from the job or from the office. */
export function findingOf(data: unknown): FindingView {
  const d = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
  return {
    source: d.source === "work_order" ? "work_order" : "office",
    finding: textOf(d.finding) ?? "No finding was written",
    meterCondition: textOf(d.meterCondition),
    meterReading: textOf(d.meterReading),
    evidence: textOf(d.evidence),
    workOrderId: textOf(d.workOrderId),
    workOrderCode: textOf(d.workOrderCode),
  };
}

/** The amount a `rebate_proposed` or `rebate_posted` event carries, in minor units. */
export function eventAmount(data: unknown): bigint | null {
  const a = typeof data === "object" && data !== null ? (data as { amount?: unknown }).amount : undefined;
  return typeof a === "string" && /^\d+$/.test(a) ? BigInt(a) : null;
}

export type RebateForm = { mode: "whole" | "amount" | "percent"; value: string };
export type RebateInput = { kind: "amount"; amount: bigint } | { kind: "percent"; bp: number } | undefined;
export type Built<T> = { ok: true; value: T } | { ok: false; problems: string[] };

/** A percent typed with up to two decimals ("12.5") as basis points, or null. */
export function percentToBp(text: string): number | null {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!m) return null;
  const bp = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0");
  return bp >= 1 && bp <= 10000 ? bp : null;
}

export interface DecisionForm {
  outcome: DisputeOutcome | "";
  /** The bill the rebate is taken from; needed only when the case names none. */
  billId: string;
  rebate: RebateForm;
  reasonCode: string;
  note: string;
}

/** The decision to send. A rebate is typed as money or a percent; the API checks the caps and the basis. */
export function decisionFromForm(form: DecisionForm, currency: string, options: { needsBill?: boolean } = {}): Built<{ outcome: DisputeOutcome; rebate: RebateInput; reasonCode: string | undefined; note: string; billId: string | undefined }> {
  const problems: string[] = [];
  if (!form.outcome) return { ok: false, problems: ["Choose an outcome"] };
  const note = form.note.trim();
  if (!note) problems.push("Say why");
  let rebate: RebateInput;
  if (form.outcome !== "rejected") {
    if (!form.reasonCode) problems.push("Choose the reason for the rebate");
    if (options.needsBill && !form.billId) problems.push("Choose the bill the rebate is taken from");
    if (form.outcome === "partly" && form.rebate.mode === "whole") problems.push("A partly upheld dispute needs an amount or a percent");
    if (form.rebate.mode === "amount") {
      const amount = parseAmount(form.rebate.value, currency);
      if (amount === null) problems.push("Type the rebate as an amount");
      else rebate = { kind: "amount", amount };
    } else if (form.rebate.mode === "percent") {
      const bp = percentToBp(form.rebate.value);
      if (bp === null) problems.push("Type the rebate as a percent from 0.01 to 100");
      else rebate = { kind: "percent", bp };
    }
  }
  if (problems.length) return { ok: false, problems };
  return { ok: true, value: { outcome: form.outcome, rebate, reasonCode: form.outcome === "rejected" ? undefined : form.reasonCode, note, billId: form.outcome !== "rejected" && form.billId ? form.billId : undefined } };
}

/** Basis points as the percent text an input holds. */
export const bpText = (bp: number): string => (bp % 100 === 0 ? String(bp / 100) : (bp / 100).toFixed(2).replace(/0$/, ""));

/** One approval's progress line: "Level 1 of 2: Accountant". */
export function approvalProgress(a: { status: string; level: number; levels: readonly string[]; decisions: readonly { level: number; decision: string }[] }): string {
  if (a.status === "approved") return "Every level approved";
  if (a.status === "rejected") return "Rejected";
  if (a.status === "cancelled") return "Withdrawn";
  const total = a.levels.length;
  const name = a.levels[a.level];
  return total > 0 ? `Waiting for level ${a.level + 1} of ${total}${name ? `: ${name}` : ""}` : "Waiting for a decision";
}

/* ---------- write-offs and waivers (D-05) ---------- */

export const WRITE_OFF_KIND_LABELS: Record<WriteOffKind, string> = { write_off: "Write-off", penalty_waiver: "Penalty waiver" };
export const WRITE_OFF_STATUS_LABELS: Record<WriteOffStatus, string> = { pending: "Awaiting approval", approved: "Approved, not posted", rejected: "Rejected", cancelled: "Withdrawn", posted: "Posted" };
export const WRITE_OFF_STATUS_TONES: Record<WriteOffStatus, Tone> = { pending: "warning", approved: "warning", rejected: "destructive", cancelled: "outline", posted: "success" };

export const WRITE_OFF_EVENT_LABELS: Record<string, string> = {
  requested: "Requested",
  approved: "Approved",
  rejected: "Rejected",
  cancelled: "Withdrawn",
  posted: "Posted to the ledger",
  post_failed: "Posting failed",
};

export interface WriteOffFormInput {
  kind: WriteOffKind;
  amount: string;
  reasonCode: string;
  note: string;
}

/** The request to send. The ceiling is the balance owing (write-off) or the penalties standing (waiver); the reason's own limit is checked too. */
export function writeOffFromForm(
  form: WriteOffFormInput,
  ctx: { currency: string; position: { balance: bigint; waivablePenalty: bigint }; reasons: readonly { code: string; kinds: readonly string[]; maxAmount?: string | undefined }[] },
): Built<{ kind: WriteOffKind; amount: bigint; reasonCode: string; note: string }> {
  const problems: string[] = [];
  const amount = parseAmount(form.amount, ctx.currency);
  const ceiling = form.kind === "write_off" ? ctx.position.balance : ctx.position.waivablePenalty;
  if (amount === null) problems.push("Type the amount");
  else if (amount > ceiling) problems.push(ceiling > 0n ? "The amount is more than can be reached on this account" : form.kind === "write_off" ? "The account owes nothing to write off" : "There are no penalty charges standing to waive");
  const reason = ctx.reasons.find((r) => r.code === form.reasonCode);
  if (!reason) problems.push("Choose a reason");
  else if (!reason.kinds.includes(form.kind)) problems.push("That reason is not for this kind of request");
  else if (amount !== null && reason.maxAmount !== undefined && amount > BigInt(reason.maxAmount)) problems.push("The amount is over the limit set for that reason");
  const note = form.note.trim();
  if (!note) problems.push("Say why");
  if (problems.length || amount === null) return { ok: false, problems };
  return { ok: true, value: { kind: form.kind, amount, reasonCode: form.reasonCode, note } };
}

/* ---------- ageing (D-06) ---------- */

export const AGEING_DIMENSION_LABELS: Record<AgeingDimension, string> = { zone: "Zone", category: "Category", collector: "Collector" };

/** The grouping from a URL value like "zone,category"; unknown words are dropped, none means zone. */
export function groupByOf(value: string | undefined): AgeingDimension[] {
  const picked = AGEING_DIMENSIONS.filter((d) => (value ?? "").split(",").includes(d));
  return picked.length ? picked : ["zone"];
}

/** The ageing page size and the offset from a URL value. */
export const AGEING_PAGE = 50;
export const offsetOf = (value: string | undefined): number => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : 0;
};

/** The label a row's group shows for a dimension. */
export function groupLabel(row: { zoneName: string | null; categoryName: string | null; collectorUserId: string | null }, dim: AgeingDimension, collectorName: (id: string) => string): string {
  if (dim === "zone") return row.zoneName ?? "No zone";
  if (dim === "category") return row.categoryName ?? "No category";
  return row.collectorUserId ? collectorName(row.collectorUserId) : "Unassigned";
}

/* ---------- settings forms ---------- */

export interface ReasonRow {
  code: string;
  label: string;
  writeOff: boolean;
  waiver: boolean;
  maxAmount: string;
  active: boolean;
}

export function reasonsToForm(value: unknown, currency: string): { reasons: ReasonRow[]; invoiceTypeCode: string } {
  const v = typeof value === "object" && value !== null ? (value as { reasons?: unknown; invoiceTypeCode?: unknown }) : {};
  const list = Array.isArray(v.reasons) ? v.reasons : [];
  const reasons = list.flatMap((r): ReasonRow[] => {
    if (typeof r !== "object" || r === null) return [];
    const x = r as { code?: unknown; label?: unknown; kinds?: unknown; maxAmount?: unknown; active?: unknown };
    const kinds = Array.isArray(x.kinds) ? x.kinds : [];
    const max = typeof x.maxAmount === "string" && /^\d+$/.test(x.maxAmount) ? x.maxAmount : "";
    return [{ code: String(x.code ?? ""), label: String(x.label ?? ""), writeOff: kinds.includes("write_off"), waiver: kinds.includes("penalty_waiver"), maxAmount: max ? minorToText(max, currency) : "", active: x.active !== false }];
  });
  return { reasons, invoiceTypeCode: typeof v.invoiceTypeCode === "string" ? v.invoiceTypeCode : "" };
}

const minorToText = (digits: string, currency: string): string => {
  const exponent = currencyExponentOf(currency);
  if (exponent === 0) return digits;
  const padded = digits.padStart(exponent + 1, "0");
  return `${padded.slice(0, -exponent)}.${padded.slice(-exponent)}`;
};

const REASON_CODE = /^[A-Z0-9_]{2,32}$/;

/** The writeOff setting to store: codes of 2 to 32 capitals, digits or underscores, each used by at least one kind. */
export function reasonsFromForm(form: { reasons: readonly ReasonRow[]; invoiceTypeCode: string }, currency: string): Built<{ reasons: { code: string; label: string; kinds: WriteOffKind[]; maxAmount?: string; active: boolean }[]; invoiceTypeCode?: string }> {
  const problems: string[] = [];
  const seen = new Set<string>();
  const reasons = form.reasons.map((r, i) => {
    const n = i + 1;
    const code = r.code.trim().toUpperCase();
    if (!REASON_CODE.test(code)) problems.push(`Reason ${n}: the code is 2 to 32 capital letters, digits or underscores`);
    else if (seen.has(code)) problems.push(`Reason ${n}: the code ${code} is used twice`);
    seen.add(code);
    const label = r.label.trim();
    if (!label || label.length > 80) problems.push(`Reason ${n}: give it a name of at most 80 characters`);
    const kinds: WriteOffKind[] = [...(r.writeOff ? (["write_off"] as const) : []), ...(r.waiver ? (["penalty_waiver"] as const) : [])];
    if (kinds.length === 0) problems.push(`Reason ${n}: choose at least one kind of request`);
    let maxAmount: string | undefined;
    if (r.maxAmount.trim()) {
      const minor = parseAmount(r.maxAmount, currency);
      if (minor === null) problems.push(`Reason ${n}: the limit is not an amount`);
      else maxAmount = minor.toString();
    }
    return { code, label, kinds, ...(maxAmount !== undefined ? { maxAmount } : {}), active: r.active };
  });
  if (reasons.length > 50) problems.push("At most 50 reasons");
  const type = form.invoiceTypeCode.trim();
  if (type.length > 40) problems.push("The invoice type code is at most 40 characters");
  if (problems.length) return { ok: false, problems };
  return { ok: true, value: { reasons, ...(type ? { invoiceTypeCode: type } : {}) } };
}

export interface DisputesForm {
  invoiceTypeCode: string;
  maxPercent: string;
  maxAmount: string;
}

export function disputesToForm(value: unknown, currency: string): DisputesForm {
  const r = typeof value === "object" && value !== null ? ((value as { rebate?: { invoiceTypeCode?: unknown; maxPercentBp?: unknown; maxAmount?: unknown } }).rebate ?? {}) : {};
  return {
    invoiceTypeCode: typeof r.invoiceTypeCode === "string" ? r.invoiceTypeCode : "",
    maxPercent: typeof r.maxPercentBp === "number" ? bpText(r.maxPercentBp) : "100",
    maxAmount: typeof r.maxAmount === "string" && /^\d+$/.test(r.maxAmount) ? minorToText(r.maxAmount, currency) : "",
  };
}

export function disputesFromForm(form: DisputesForm, currency: string): Built<{ rebate: { invoiceTypeCode: string | null; maxPercentBp: number; maxAmount: string | null } }> {
  const problems: string[] = [];
  const bp = percentToBp(form.maxPercent);
  if (bp === null) problems.push("The most a rebate may be is a percent from 0.01 to 100");
  let maxAmount: string | null = null;
  if (form.maxAmount.trim()) {
    const minor = parseAmount(form.maxAmount, currency);
    if (minor === null) problems.push("The most a rebate may be is not an amount");
    else maxAmount = minor.toString();
  }
  const code = form.invoiceTypeCode.trim();
  if (code.length > 60) problems.push("The invoice type code is at most 60 characters");
  if (problems.length || bp === null) return { ok: false, problems };
  return { ok: true, value: { rebate: { invoiceTypeCode: code || null, maxPercentBp: bp, maxAmount } } };
}

/** Ageing limits typed as "0, 30, 60, 90": ascending whole days, 1 to 11 of them. */
export function upperDaysFromForm(text: string): Built<{ upperDays: number[] }> {
  const parts = text.split(/[,\s]+/).filter(Boolean);
  if (parts.length === 0) return { ok: false, problems: ["Give at least one limit"] };
  if (parts.length > 11) return { ok: false, problems: ["At most 11 limits"] };
  const nums = parts.map((p) => (/^\d{1,4}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => Number.isNaN(n) || n > 3650)) return { ok: false, problems: ["Limits are whole days from 0 to 3650"] };
  if (nums.some((n, i) => i > 0 && n <= nums[i - 1]!)) return { ok: false, problems: ["Each limit must be larger than the one before"] };
  return { ok: true, value: { upperDays: nums } };
}

export const upperDaysToForm = (value: unknown): string => {
  const list = typeof value === "object" && value !== null ? (value as { upperDays?: unknown }).upperDays : undefined;
  return Array.isArray(list) ? list.join(", ") : "0, 30, 60, 90";
};

/** Bucket names for the limits, as the API builds them (for the settings preview). */
export function bucketNames(upperDays: readonly number[]): string[] {
  const names = upperDays.map((upper, i) => (i === 0 ? (upper === 0 ? "Current" : `Up to ${upper}`) : `${upperDays[i - 1]! + 1}-${upper}`));
  return [...names, `${upperDays[upperDays.length - 1]}+`];
}

/** One line saying what a stored version of one of these settings holds, for the history. */
export function summarizeMoneySetting(key: string, value: unknown): string {
  const v = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  if (key === COLLECTIONS_MONEY_KEYS.ageing) return `Limits ${upperDaysToForm(value)} days`;
  if (key === COLLECTIONS_MONEY_KEYS.writeOff) {
    const reasons = Array.isArray(v.reasons) ? v.reasons : [];
    return `${reasons.length} reason code${reasons.length === 1 ? "" : "s"}`;
  }
  if (key === COLLECTIONS_MONEY_KEYS.disputes) {
    const r = (v.rebate ?? {}) as { maxPercentBp?: number; maxAmount?: string | null };
    return `Rebate at most ${bpText(r.maxPercentBp ?? 10000)}%${r.maxAmount ? ` and ${r.maxAmount} minor units` : ""}`;
  }
  const levels = Array.isArray(v.levels) ? v.levels : [];
  return levels.length ? `${levels.length} approval level${levels.length === 1 ? "" : "s"}` : "No approval levels";
}

/** The keys edited on the Disputes and write-offs settings page. */
export const COLLECTIONS_MONEY_KEYS = {
  disputes: "collections.disputes",
  writeOff: "collections.writeOff",
  ageing: "collections.ageing",
  rebateApproval: "approvals.collections.dispute_rebate",
  writeOffApproval: "approvals.collections.write_off",
  waiverApproval: "approvals.collections.penalty_waiver",
} as const;

export const COLLECTIONS_MONEY_KEY_LIST: readonly string[] = Object.values(COLLECTIONS_MONEY_KEYS);

/** The bills a dispute can be about: invoices and debit notes that no reversal has voided. */
export function disputableDocuments<T extends { id: string; kind: string; reversesDocumentId: string | null }>(documents: readonly T[]): T[] {
  const voided = new Set(documents.flatMap((d) => (d.kind === "reversal" && d.reversesDocumentId ? [d.reversesDocumentId] : [])));
  return documents.filter((d) => (d.kind === "invoice" || d.kind === "debit_note") && !voided.has(d.id));
}

/** Where "open a dispute" from a reading disagreement goes: the disagreement is attached only while it is open (the API checks that). */
export function disputeFromDisagreementHref(accountNumber: string, disagreement: { id: string; state: string }): string {
  return `/collections/disputes/new?account=${encodeURIComponent(accountNumber)}${disagreement.state === "open" ? `&disagreement=${disagreement.id}` : ""}`;
}
