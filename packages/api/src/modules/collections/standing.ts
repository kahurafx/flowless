import { addDays, COMMITMENT_STATUSES, type CommitmentEventKind, type CommitmentStatus } from "@flowless/shared-types";
import { z } from "zod";

/*
 * Commitments (D-02), pure. A commitment is a schedule of installments; payments received since it started
 * count against it as a running total (money paid early covers a later installment, money paid late still
 * covers it). Nothing here is stored: the status comes from the event log and the standing from the schedule,
 * the payments and `today`.
 *
 * An installment is missed when its due date plus the grace days has passed and the total paid so far is less
 * than the total due up to and including that installment. The commitment is in good standing while it is
 * active (no terminal event), nothing is missed, and it is not yet fully paid (a fully paid commitment has
 * done its job and no longer shields the account).
 */

export interface InstallmentTerm {
  no: number;
  dueOn: string;
  amount: bigint;
}

export interface PaymentFact {
  /** Effective date of the payment (YYYY-MM-DD). */
  on: string;
  amount: bigint;
}

export interface Standing {
  paid: bigint;
  total: bigint;
  /** Fully paid. */
  met: boolean;
  /** The first installment missed as of `today`, or null. */
  missedNo: number | null;
  /** The next installment not yet covered and not yet missed, for display. */
  nextDue: InstallmentTerm | null;
}

export function standingOf(installments: readonly InstallmentTerm[], payments: readonly PaymentFact[], today: string, graceDays: number): Standing {
  const ordered = [...installments].sort((a, b) => a.no - b.no);
  const total = ordered.reduce((sum, i) => sum + i.amount, 0n);
  const paid = payments.filter((p) => p.on <= today).reduce((sum, p) => sum + p.amount, 0n);
  let missedNo: number | null = null;
  let nextDue: InstallmentTerm | null = null;
  let cumulative = 0n;
  for (const installment of ordered) {
    cumulative += installment.amount;
    if (paid >= cumulative) continue;
    if (addDays(installment.dueOn, graceDays) < today) {
      missedNo ??= installment.no;
    } else {
      nextDue ??= installment;
    }
  }
  return { paid, total, met: total > 0n && paid >= total, missedNo, nextDue };
}

/** The status the event log says: the terminal event if there is one, else active. */
export function statusOf(events: readonly { kind: CommitmentEventKind }[]): CommitmentStatus {
  for (const e of events) {
    if (e.kind === "defaulted") return "defaulted";
    if (e.kind === "completed") return "completed";
    if (e.kind === "cancelled") return "cancelled";
  }
  return "active";
}

export function goodStanding(status: CommitmentStatus, standing: Standing): boolean {
  return status === "active" && standing.missedNo === null && !standing.met;
}

// ---- the schedule a commitment is created with ----

/** A kind of commitment an organization offers (single promise, installments, others). */
export const commitmentKindSchema = z.object({
  key: z.string().trim().min(1).max(40).regex(/^[a-z0-9_-]+$/),
  label: z.string().trim().min(1).max(80),
  /** 1 means a single promise. */
  maxInstallments: z.number().int().min(1).max(60),
  /** The last installment is due within this many days of the start. */
  maxSpanDays: z.number().int().min(1).max(1095),
  active: z.boolean().default(true),
});
export type CommitmentKind = z.infer<typeof commitmentKindSchema>;

export const commitmentsConfigSchema = z
  .object({
    /** Days after the due date before an unpaid installment counts as missed. */
    graceDays: z.number().int().min(0).max(30).default(2),
    kinds: z.array(commitmentKindSchema).min(1).max(20),
  })
  .superRefine((v, ctx) => {
    const keys = v.kinds.map((k) => k.key);
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", path: ["kinds"], message: "Commitment kind keys must be unique" });
  });
export type CommitmentsConfig = z.infer<typeof commitmentsConfigSchema>;

export const DEFAULT_COMMITMENTS: CommitmentsConfig = commitmentsConfigSchema.parse({
  graceDays: 2,
  kinds: [
    { key: "single_promise", label: "Single promise to pay", maxInstallments: 1, maxSpanDays: 30 },
    { key: "installments", label: "Payment plan in installments", maxInstallments: 12, maxSpanDays: 365 },
  ],
});

/** Problems with a proposed schedule, in words for the person entering it (empty when fine). */
export function scheduleProblems(kind: CommitmentKind, total: bigint, startsOn: string, installments: readonly { dueOn: string; amount: bigint }[]): string[] {
  const problems: string[] = [];
  if (!kind.active) problems.push(`The commitment kind ${kind.label} is not offered`);
  if (installments.length === 0) problems.push("Add at least one installment");
  if (installments.length > kind.maxInstallments) problems.push(`${kind.label} allows at most ${kind.maxInstallments} installment${kind.maxInstallments === 1 ? "" : "s"}`);
  if (installments.some((i) => i.amount <= 0n)) problems.push("Every installment must be more than zero");
  const sum = installments.reduce((s, i) => s + i.amount, 0n);
  if (installments.length > 0 && sum !== total) problems.push(`The installments add up to ${sum} but the commitment is for ${total}`);
  const dates = installments.map((i) => i.dueOn);
  if (dates.some((d, idx) => idx > 0 && d <= dates[idx - 1]!)) problems.push("Installments must be in date order, one date each");
  if (dates.some((d) => d < startsOn)) problems.push("An installment cannot fall due before the commitment starts");
  const last = dates.at(-1);
  if (last && last > addDays(startsOn, kind.maxSpanDays)) problems.push(`${kind.label} must be finished within ${kind.maxSpanDays} days of the start`);
  return problems;
}

export { COMMITMENT_STATUSES };
