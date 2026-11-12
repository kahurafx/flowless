import { addDays } from "@flowless/shared-types";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEFAULT_RULES, evaluateAccount, evaluateAll, rulesSchema, stagesFor, type ArrearsFact, type Stage } from "./rules";
import { DEFAULT_COMMITMENTS, commitmentsConfigSchema, goodStanding, scheduleProblems, standingOf, statusOf } from "./standing";

const TODAY = "2025-06-30";
const CAT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const stage = (over: Partial<Stage> & { key: string }): Stage => ({ name: over.key, action: "collector_task", minDaysOverdue: 0, minBalance: "1", categoryIds: [], repeatAfterDays: 14, ...over });
const fact = (daysAgo: number, overdue: bigint, categoryId: string | null = null): ArrearsFact => ({ accountId: "a", categoryId, overdue, oldestDueOn: addDays(TODAY, -daysAgo) });

describe("stage evaluation (D-01)", () => {
  const stages = DEFAULT_RULES.stages;
  it("table: the highest stage reached, by days and balance", () => {
    const at = (days: number, amt = 1000n) => evaluateAccount(stages, fact(days, amt), TODAY)?.stage.key ?? null;
    expect(at(0)).toBeNull();
    expect(at(6)).toBeNull();
    expect(at(7)).toBe("reminder");
    expect(at(21)).toBe("final_notice");
    expect(at(30)).toBe("collector_visit");
    expect(at(44)).toBe("collector_visit");
    expect(at(45)).toBe("disconnection");
    expect(at(400)).toBe("disconnection");
  });
  it("needs overdue money and a due date", () => {
    expect(evaluateAccount(stages, fact(90, 0n), TODAY)).toBeNull();
    expect(evaluateAccount(stages, { accountId: "a", categoryId: null, overdue: 100n, oldestDueOn: null }, TODAY)).toBeNull();
  });
  it("applies the minimum balance", () => {
    const rules = [stage({ key: "big", minDaysOverdue: 10, minBalance: "5000" })];
    expect(evaluateAccount(rules, fact(20, 4999n), TODAY)).toBeNull();
    expect(evaluateAccount(rules, fact(20, 5000n), TODAY)?.stage.key).toBe("big");
  });
  it("lets a category-specific stage replace the general one of the same key", () => {
    const rules = [stage({ key: "visit", minDaysOverdue: 30 }), stage({ key: "visit", minDaysOverdue: 60, categoryIds: [CAT] })];
    expect(evaluateAccount(rules, fact(40, 100n, null), TODAY)?.stage.key).toBe("visit");
    expect(evaluateAccount(rules, fact(40, 100n, CAT), TODAY)).toBeNull(); // the category waits longer
    expect(evaluateAccount(rules, fact(70, 100n, CAT), TODAY)?.stage.categoryIds).toEqual([CAT]);
    expect(evaluateAccount(rules, fact(40, 100n, OTHER), TODAY)?.stage.categoryIds).toEqual([]);
    expect(stagesFor(rules, CAT)).toHaveLength(1);
  });
  it("validates rules: no doubled stage, minimum balance at least 1", () => {
    expect(rulesSchema.safeParse({ stages: [{ key: "a", name: "A", action: "reminder", minDaysOverdue: 1 }, { key: "a", name: "A2", action: "reminder", minDaysOverdue: 2 }] }).success).toBe(false);
    expect(rulesSchema.safeParse({ stages: [{ key: "a", name: "A", action: "reminder", minDaysOverdue: 1, minBalance: "0" }] }).success).toBe(false);
    expect(rulesSchema.parse({}).enabled).toBe(false);
  });

  const stageArb = fc.record({ key: fc.constantFrom("a", "b", "c", "d"), minDaysOverdue: fc.integer({ min: 0, max: 120 }), minBalance: fc.integer({ min: 1, max: 5000 }).map(String), cat: fc.boolean() });
  const rulesArb = fc.array(stageArb, { maxLength: 8 }).map((list) => {
    const seen = new Set<string>();
    const out: Stage[] = [];
    for (const s of list) {
      const id = `${s.key}:${s.cat}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(stage({ key: s.key, minDaysOverdue: s.minDaysOverdue, minBalance: s.minBalance, categoryIds: s.cat ? [CAT] : [] }));
    }
    return out;
  });
  const rank = (hit: ReturnType<typeof evaluateAccount>) => (hit ? [hit.stage.minDaysOverdue, Number(BigInt(hit.stage.minBalance))] : [-1, -1]);
  const atLeast = (a: number[], b: number[]) => a[0]! > b[0]! || (a[0] === b[0] && a[1]! >= b[1]!);

  it("property: more days or more balance never lowers the stage", () => {
    fc.assert(
      fc.property(rulesArb, fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 200 }), fc.integer({ min: 1, max: 6000 }), fc.integer({ min: 0, max: 6000 }), fc.constantFrom<string | null>(null, CAT), (rules, d, extraDays, bal, extraBal, cat) => {
        const base = evaluateAccount(rules, fact(d, BigInt(bal), cat), TODAY);
        const more = evaluateAccount(rules, fact(d + extraDays, BigInt(bal + extraBal), cat), TODAY);
        expect(atLeast(rank(more), rank(base))).toBe(true);
      }),
    );
  });
  it("property: deterministic, and a result always meets its own thresholds", () => {
    fc.assert(
      fc.property(rulesArb, fc.integer({ min: 0, max: 200 }), fc.integer({ min: 1, max: 6000 }), fc.constantFrom<string | null>(null, CAT), (rules, d, bal, cat) => {
        const f = fact(d, BigInt(bal), cat);
        const one = evaluateAccount(rules, f, TODAY);
        expect(evaluateAccount(rules, f, TODAY)?.stage).toEqual(one?.stage);
        expect(evaluateAll(rules, [f], TODAY).get("a")?.stage).toEqual(one?.stage);
        if (one) {
          expect(d).toBeGreaterThanOrEqual(one.stage.minDaysOverdue);
          expect(BigInt(bal)).toBeGreaterThanOrEqual(BigInt(one.stage.minBalance));
          expect(one.stage.categoryIds.length === 0 || (cat !== null && one.stage.categoryIds.includes(cat))).toBe(true);
        }
      }),
    );
  });
  it("property: a category-specific stage of the same key always beats the general one for that category", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 200 }), (general, specific, d) => {
        const rules = [stage({ key: "k", minDaysOverdue: general }), stage({ key: "k", minDaysOverdue: specific, categoryIds: [CAT] })];
        const hit = evaluateAccount(rules, fact(d, 10n, CAT), TODAY);
        expect(hit !== null).toBe(d >= specific);
        if (hit) expect(hit.stage.categoryIds).toEqual([CAT]);
      }),
    );
  });
});

describe("commitment standing (D-02)", () => {
  const plan = [
    { no: 1, dueOn: "2025-06-10", amount: 1000n },
    { no: 2, dueOn: "2025-06-20", amount: 1000n },
    { no: 3, dueOn: "2025-07-10", amount: 1000n },
  ];
  const pay = (on: string, amount: bigint) => ({ on, amount });
  it("table: good while paid up to the schedule, missed after grace", () => {
    expect(standingOf(plan, [], "2025-06-10", 2).missedNo).toBeNull();
    expect(standingOf(plan, [], "2025-06-12", 2).missedNo).toBeNull(); // inside grace
    expect(standingOf(plan, [], "2025-06-13", 2).missedNo).toBe(1);
    expect(standingOf(plan, [pay("2025-06-09", 1000n)], "2025-06-22", 2).missedNo).toBeNull();
    expect(standingOf(plan, [pay("2025-06-09", 1000n)], "2025-06-23", 2).missedNo).toBe(2);
    // Paying late still covers it; paying early covers a later one.
    expect(standingOf(plan, [pay("2025-06-15", 1000n)], "2025-06-16", 2).missedNo).toBeNull();
    expect(standingOf(plan, [pay("2025-06-01", 2000n)], "2025-06-23", 2).missedNo).toBeNull();
    expect(standingOf(plan, [pay("2025-06-01", 3000n)], "2025-08-01", 2)).toMatchObject({ met: true, missedNo: null });
    expect(standingOf(plan, [], "2025-06-01", 2).nextDue?.no).toBe(1);
  });
  it("ignores payments dated after today", () => {
    expect(standingOf(plan, [pay("2025-07-01", 3000n)], "2025-06-25", 2).paid).toBe(0n);
  });
  it("good standing needs an active commitment, nothing missed and not yet fully paid", () => {
    const ok = standingOf(plan, [], "2025-06-01", 2);
    expect(goodStanding("active", ok)).toBe(true);
    expect(goodStanding("defaulted", ok)).toBe(false);
    expect(goodStanding("cancelled", ok)).toBe(false);
    expect(goodStanding("active", standingOf(plan, [], "2025-06-30", 2))).toBe(false);
    expect(goodStanding("active", standingOf(plan, [pay("2025-06-01", 3000n)], "2025-06-02", 2))).toBe(false);
  });
  it("derives the status from the event log", () => {
    expect(statusOf([{ kind: "created" }])).toBe("active");
    expect(statusOf([{ kind: "created" }, { kind: "defaulted" }])).toBe("defaulted");
    expect(statusOf([{ kind: "created" }, { kind: "completed" }])).toBe("completed");
    expect(statusOf([{ kind: "created" }, { kind: "cancelled" }])).toBe("cancelled");
  });
  it("property: cumulative paid at or above cumulative due (with grace) is good standing", () => {
    const amounts = fc.array(fc.integer({ min: 1, max: 5000 }), { minLength: 1, maxLength: 6 });
    fc.assert(
      fc.property(amounts, fc.integer({ min: 0, max: 10 }), fc.integer({ min: 0, max: 120 }), (list, grace, offset) => {
        const terms = list.map((a, i) => ({ no: i + 1, dueOn: addDays("2025-01-01", (i + 1) * 10), amount: BigInt(a) }));
        const today = addDays("2025-01-01", offset);
        // Paid in full on day 0: never missed, whatever today is.
        expect(standingOf(terms, [pay("2025-01-01", terms.reduce((s, t) => s + t.amount, 0n))], today, grace).missedNo).toBeNull();
        // Nothing paid: the first installment past grace is the one missed.
        const first = terms.find((t) => addDays(t.dueOn, grace) < today);
        expect(standingOf(terms, [], today, grace).missedNo).toBe(first?.no ?? null);
        // Paid exactly what is due so far (with grace) on time: not missed.
        const dueSoFar = terms.filter((t) => addDays(t.dueOn, grace) < today).reduce((s, t) => s + t.amount, 0n);
        expect(standingOf(terms, dueSoFar > 0n ? [pay("2025-01-01", dueSoFar)] : [], today, grace).missedNo).toBeNull();
        // More paid never makes it worse.
        const less = standingOf(terms, [pay("2025-01-01", dueSoFar / 2n)], today, grace).missedNo;
        const more = standingOf(terms, [pay("2025-01-01", dueSoFar)], today, grace).missedNo;
        expect(more === null || (less !== null && more >= less)).toBe(true);
      }),
    );
  });
});

describe("commitment schedules", () => {
  const single = DEFAULT_COMMITMENTS.kinds[0]!;
  const plan = DEFAULT_COMMITMENTS.kinds[1]!;
  it("accepts a schedule that adds up, in order, within the span", () => {
    expect(scheduleProblems(single, 500n, "2025-06-01", [{ dueOn: "2025-06-15", amount: 500n }])).toEqual([]);
    expect(scheduleProblems(plan, 900n, "2025-06-01", [{ dueOn: "2025-06-15", amount: 300n }, { dueOn: "2025-07-15", amount: 600n }])).toEqual([]);
  });
  it("names what is wrong", () => {
    expect(scheduleProblems(single, 500n, "2025-06-01", [{ dueOn: "2025-06-15", amount: 200n }, { dueOn: "2025-06-20", amount: 300n }]).join()).toMatch(/at most 1/);
    expect(scheduleProblems(plan, 900n, "2025-06-01", [{ dueOn: "2025-06-15", amount: 300n }]).join()).toMatch(/add up to 300/);
    expect(scheduleProblems(plan, 600n, "2025-06-01", [{ dueOn: "2025-07-15", amount: 300n }, { dueOn: "2025-06-15", amount: 300n }]).join()).toMatch(/date order/);
    expect(scheduleProblems(plan, 300n, "2025-06-01", [{ dueOn: "2025-05-15", amount: 300n }]).join()).toMatch(/before the commitment starts/);
    expect(scheduleProblems(single, 300n, "2025-06-01", [{ dueOn: "2026-06-15", amount: 300n }]).join()).toMatch(/within 30 days/);
    expect(scheduleProblems({ ...single, active: false }, 300n, "2025-06-01", [{ dueOn: "2025-06-15", amount: 300n }]).join()).toMatch(/not offered/);
  });
  it("refuses duplicate kind keys", () => {
    expect(commitmentsConfigSchema.safeParse({ kinds: [DEFAULT_COMMITMENTS.kinds[0], DEFAULT_COMMITMENTS.kinds[0]] }).success).toBe(false);
  });
});
