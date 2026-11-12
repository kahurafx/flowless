import {
  COMMITMENT_STATUSES,
  EXCLUSION_REASONS,
  SERVICE_REQUEST_RESULTS,
  STAGE_ACTIONS,
  TASK_OUTCOMES,
  TASK_STATUSES,
  type CommitmentStatus,
  type ExclusionReason,
  type ServiceRequestResult,
  type StageAction,
  type TaskOutcome,
  type TaskStatus,
} from "@flowless/shared-types";
import type { Tone } from "./payments-view";

/*
 * The pure part of the Collections task, commitment, disconnection and request screens (D-01 to D-03):
 * labels, tones, filter parsing, the schedule helpers of the commitment form. No I/O; the API stays the
 * authority and validates again.
 */

export const STAGE_ACTION_LABELS: Record<StageAction, string> = {
  reminder: "Reminder",
  final_notice: "Final notice",
  disconnection_list: "Disconnection list",
  collector_task: "Collector task",
};

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = { open: "Open", in_progress: "In progress", done: "Done", cancelled: "Cancelled" };
export const TASK_STATUS_TONES: Record<TaskStatus, Tone> = { open: "info", in_progress: "warning", done: "success", cancelled: "outline" };

export const TASK_OUTCOME_LABELS: Record<TaskOutcome, string> = {
  paid: "Paid",
  promised: "Promised to pay",
  unreachable: "Could not be reached",
  refused: "Refused",
  disputed: "Disputes the bill",
  no_action: "No action needed",
  cleared: "Arrears cleared",
  superseded: "Replaced by a later stage",
  disconnected: "Disconnected",
  other: "Other",
};

/** The outcomes a person picks (the API refuses the system's own: cleared, superseded, disconnected). */
export const STAFF_OUTCOMES = ["paid", "promised", "unreachable", "refused", "disputed", "no_action", "other"] as const satisfies readonly TaskOutcome[];

export const TASK_EVENT_LABELS: Record<string, string> = {
  created: "Raised",
  assigned: "Assigned",
  started: "Started",
  noted: "Note added",
  completed: "Completed",
  cancelled: "Cancelled",
};

export const COMMITMENT_STATUS_LABELS: Record<CommitmentStatus, string> = { active: "Active", defaulted: "Defaulted", completed: "Completed", cancelled: "Cancelled" };
export const COMMITMENT_STATUS_TONES: Record<CommitmentStatus, Tone> = { active: "info", defaulted: "destructive", completed: "success", cancelled: "outline" };

/** One line for a commitment: an active one is in good standing, or an installment was missed, or it is paid up and waiting to complete. */
export function commitmentState(c: { status: CommitmentStatus; goodStanding: boolean; missedInstallmentNo: number | null }): { label: string; tone: Tone } {
  if (c.status !== "active") return { label: COMMITMENT_STATUS_LABELS[c.status], tone: COMMITMENT_STATUS_TONES[c.status] };
  if (c.missedInstallmentNo !== null) return { label: `Installment ${c.missedInstallmentNo} missed`, tone: "destructive" };
  if (c.goodStanding) return { label: "Active, in good standing", tone: "success" };
  return { label: "Paid up, completes at the next check", tone: "info" };
}

export const COMMITMENT_EVENT_LABELS: Record<string, string> = { created: "Commitment made", defaulted: "Defaulted", completed: "Completed", cancelled: "Cancelled" };

export const EXCLUSION_REASON_LABELS: Record<ExclusionReason, string> = {
  commitment_in_good_standing: "Commitment in good standing",
  open_dispute: "Open dispute",
  open_reading_disagreement: "Open reading disagreement",
  pending_payment_claim: "Pending payment claim",
};

export const REQUEST_RESULT_LABELS: Record<ServiceRequestResult, string> = { executed: "Carried out", held: "Held back", not_executed: "Not carried out", cancelled: "Cancelled" };
export const REQUEST_RESULT_TONES: Record<ServiceRequestResult, Tone> = { executed: "success", held: "warning", not_executed: "destructive", cancelled: "outline" };

export const REQUEST_KIND_LABELS = { disconnection: "Disconnection", reconnection: "Reconnection" } as const;
export const REQUEST_MODE_LABELS = { work_order: "Field job", office: "Recorded by the office" } as const;

export const RAISE_STATUS_LABELS = {
  raised: "Job raised",
  already_raised: "Already raised",
  excluded: "Kept off the list",
  not_on_list: "Not on the list any more",
  no_service_point: "No service point",
} as const;
export type RaiseStatus = keyof typeof RAISE_STATUS_LABELS;

/* ---------- URL filters ---------- */

export const TASK_VIEWS = [
  { value: "open", label: "Open tasks" },
  { value: "mine", label: "My tasks" },
  { value: "worklist", label: "Collector worklist" },
  { value: "closed", label: "Closed" },
] as const;
export type TaskView = (typeof TASK_VIEWS)[number]["value"];
export const taskViewOf = (value: string | undefined): TaskView => TASK_VIEWS.find((v) => v.value === value)?.value ?? "open";

const pick = <T extends string>(all: readonly T[], value: string | undefined): T | undefined => all.find((x) => x === value);
export const stageActionOf = (v: string | undefined) => pick(STAGE_ACTIONS, v);
export const taskStatusOf = (v: string | undefined) => pick(TASK_STATUSES, v);
export const commitmentStatusOf = (v: string | undefined) => pick(COMMITMENT_STATUSES, v);
export const requestResultOf = (v: string | undefined) => pick(SERVICE_REQUEST_RESULTS, v);
export const requestKindOf = (v: string | undefined) => pick(["disconnection", "reconnection"] as const, v);
export const exclusionReasonOf = (v: string | undefined) => pick(EXCLUSION_REASONS, v);
export const outcomeLabel = (o: string | null) => (o && o in TASK_OUTCOME_LABELS ? TASK_OUTCOME_LABELS[o as TaskOutcome] : o);

export const stageActionOptions = STAGE_ACTIONS.map((value) => ({ value, label: STAGE_ACTION_LABELS[value] }));
export const commitmentStatusOptions = COMMITMENT_STATUSES.map((value) => ({ value, label: COMMITMENT_STATUS_LABELS[value] }));

/** Non-negative integer from the URL (`page`), 0 when it is not one. */
export const pageOf = (v: string | undefined): number => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 100_000 ? n : 0;
};

/* ---------- what a task offers (wayfinding; the procedure decides) ---------- */

export type TaskStep = "assign" | "start" | "note" | "complete" | "cancel";
export function taskSteps(status: TaskStatus): TaskStep[] {
  if (status === "open") return ["assign", "start", "note", "complete", "cancel"];
  if (status === "in_progress") return ["assign", "note", "complete", "cancel"];
  return [];
}

/** Age in whole days to a tone: a task older than a week is worth a look, older than a fortnight is late. */
export const taskAgeTone = (days: number): Tone => (days >= 14 ? "destructive" : days >= 7 ? "warning" : "secondary");
export const ageText = (days: number) => (days === 0 ? "Today" : days === 1 ? "1 day" : `${days} days`);

/* ---------- the commitment form ---------- */

export interface InstallmentDraft {
  dueOn: string;
  amount: string;
}

const addDaysTo = (iso: string, days: number): string => {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};

/**
 * Splits `total` (minor units) into `count` installments, a fortnight apart by default, the remainder going
 * to the first so they add up exactly. Amounts come back as minor-unit bigints; the form formats them.
 */
export function splitEvenly(total: bigint, count: number, firstDue: string, everyDays = 14): { dueOn: string; amount: bigint }[] {
  if (count < 1 || total <= 0n) return [];
  const n = BigInt(count);
  const share = total / n;
  const extra = total - share * n;
  return Array.from({ length: count }, (_, i) => ({ dueOn: addDaysTo(firstDue, i * everyDays), amount: i === 0 ? share + extra : share }));
}

export const sumAmounts = (items: readonly { amount: bigint }[]): bigint => items.reduce((s, i) => s + i.amount, 0n);

/** A message when the typed schedule cannot be right, before the API says it fully (null = fine as far as the form can tell). */
export function scheduleHint(total: bigint | null, installments: readonly { dueOn: string; amount: bigint | null }[]): string | null {
  if (total === null) return "Enter the total as an amount like 5000.00";
  if (installments.length === 0) return "Add at least one installment";
  if (installments.some((i) => i.amount === null || i.dueOn === "")) return "Every installment needs a date and an amount";
  const sum = sumAmounts(installments.map((i) => ({ amount: i.amount ?? 0n })));
  if (sum !== total) return sum < total ? "The installments add up to less than the total" : "The installments add up to more than the total";
  const dates = installments.map((i) => i.dueOn);
  if (dates.some((d, i) => i > 0 && d <= dates[i - 1]!)) return "Installments must be in date order, one date each";
  return null;
}

/** Where the money stands against the schedule: the share of the total covered, as a whole percent. */
export const paidPercent = (paid: bigint, total: bigint): number => (total <= 0n ? 0 : Number(((paid > total ? total : paid) * 100n) / total));
