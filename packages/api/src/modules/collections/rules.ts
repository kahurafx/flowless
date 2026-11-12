import { daysBetween, STAGE_ACTIONS } from "@flowless/shared-types";
import { z } from "zod";

/*
 * Staged collection rules (D-01), pure: no I/O, today is an input. An organization lists stages; an account
 * with arrears is at the highest stage whose thresholds it meets. Money is bigint minor units.
 *
 * A stage fits an account when it has been overdue for at least `minDaysOverdue` days (counted from its oldest
 * overdue due date) and owes at least `minBalance` that is overdue. A stage may be limited to categories
 * (`categoryIds`); a category-specific stage replaces the general stage of the same key for that category, so a
 * tenant can be stricter or more lenient for one kind of customer without touching the rest.
 */

const minor = z.string().regex(/^\d{1,18}$/, "Minor units, whole number");

export const stageSchema = z.object({
  /** Stable key: tasks are one per account and stage key. A general stage and category-specific ones may share it. */
  key: z.string().trim().min(1).max(40).regex(/^[a-z0-9_-]+$/, "Lower-case letters, digits, dash, underscore"),
  name: z.string().trim().min(1).max(80),
  action: z.enum(STAGE_ACTIONS),
  minDaysOverdue: z.number().int().min(0).max(3650),
  /** Overdue amount, minor units, at or above which the stage applies (at least 1: nothing is collected from zero). */
  minBalance: minor.default("1"),
  /** Empty: every category. */
  categoryIds: z.array(z.uuid()).max(50).default([]),
  /** After a collector or manager closes this stage's task, wait this many days before raising another while the arrears last. */
  repeatAfterDays: z.number().int().min(0).max(365).default(14),
  /** Notice stages: the Communications template key (default `collections.reminder` / `collections.final_notice`). */
  template: z.string().trim().min(1).max(100).optional(),
});
export type Stage = z.infer<typeof stageSchema>;

export const rulesSchema = z
  .object({
    /** The daily run does nothing until the organization turns it on. An on-demand run always works. */
    enabled: z.boolean().default(false),
    stages: z.array(stageSchema).max(30).default([]),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.stages.forEach((stage, index) => {
      const id = `${stage.key}:${[...stage.categoryIds].sort().join(",")}`;
      if (seen.has(id)) ctx.addIssue({ code: "custom", path: ["stages", index, "key"], message: `Stage ${stage.key} is listed twice for the same categories` });
      seen.add(id);
      if (BigInt(stage.minBalance) < 1n) ctx.addIssue({ code: "custom", path: ["stages", index, "minBalance"], message: "At least 1" });
    });
  });
export type CollectionRules = z.infer<typeof rulesSchema>;

export const DEFAULT_RULES: CollectionRules = rulesSchema.parse({
  enabled: false,
  stages: [
    { key: "reminder", name: "Reminder", action: "reminder", minDaysOverdue: 7 },
    { key: "final_notice", name: "Final notice", action: "final_notice", minDaysOverdue: 21 },
    { key: "collector_visit", name: "Collector visit", action: "collector_task", minDaysOverdue: 30 },
    { key: "disconnection", name: "Disconnection list", action: "disconnection_list", minDaysOverdue: 45 },
  ],
});

/** What the evaluator knows of one account: overdue money from Billing, nothing else. */
export interface ArrearsFact {
  accountId: string;
  categoryId: string | null;
  /** Overdue amount counted for rules (already native-only unless the organization includes imported arrears). Minor units. */
  overdue: bigint;
  /** The oldest due date among the overdue amounts counted; null when nothing is overdue. */
  oldestDueOn: string | null;
}

export interface StageHit {
  stage: Stage;
  /** Position in the rules list: ties on thresholds go to the later stage. */
  index: number;
  daysOverdue: number;
}

/** The stages in force for a category: per key, the category-specific stage if there is one, else the general one. */
export function stagesFor(stages: readonly Stage[], categoryId: string | null): { stage: Stage; index: number }[] {
  const byKey = new Map<string, { stage: Stage; index: number; specific: boolean }>();
  stages.forEach((stage, index) => {
    const specific = stage.categoryIds.length > 0;
    if (specific && (categoryId === null || !stage.categoryIds.includes(categoryId))) return;
    const held = byKey.get(stage.key);
    if (!held || (specific && !held.specific)) byKey.set(stage.key, { stage, index, specific });
  });
  return [...byKey.values()].map(({ stage, index }) => ({ stage, index }));
}

/** The highest stage the account has reached on `today`, or null (nothing overdue, or below every threshold). */
export function evaluateAccount(stages: readonly Stage[], fact: ArrearsFact, today: string): StageHit | null {
  if (fact.overdue <= 0n || fact.oldestDueOn === null) return null;
  const days = Math.max(0, daysBetween(fact.oldestDueOn, today));
  let best: StageHit | null = null;
  for (const { stage, index } of stagesFor(stages, fact.categoryId)) {
    if (days < stage.minDaysOverdue || fact.overdue < BigInt(stage.minBalance)) continue;
    if (!best || stage.minDaysOverdue > best.stage.minDaysOverdue || (stage.minDaysOverdue === best.stage.minDaysOverdue && (BigInt(stage.minBalance) > BigInt(best.stage.minBalance) || (BigInt(stage.minBalance) === BigInt(best.stage.minBalance) && index > best.index)))) {
      best = { stage, index, daysOverdue: days };
    }
  }
  return best;
}

/** Every account's stage; accounts below every threshold are absent. Deterministic: the same input gives the same answer. */
export function evaluateAll(stages: readonly Stage[], facts: readonly ArrearsFact[], today: string): Map<string, StageHit> {
  const out = new Map<string, StageHit>();
  for (const fact of facts) {
    const hit = evaluateAccount(stages, fact, today);
    if (hit) out.set(fact.accountId, hit);
  }
  return out;
}
