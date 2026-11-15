import { describe, expect, it } from "vitest";
import { billedUnitsOver, type BilledLine } from "./billed-units-math";

const line = (over: Partial<BilledLine>): BilledLine => ({ accountId: "a", type: "consumption", from: "2025-02-01", to: "2025-02-28", quantity: 28, estimated: false, ...over });
const one = (lines: BilledLine[], from: string, to: string) => billedUnitsOver(lines, from, to)[0]!;

describe("billedUnitsOver (R-01)", () => {
  it("spreads a line over its service days and takes the overlap with the window", () => {
    expect(one([line({})], "2025-02-01", "2025-02-28")).toMatchObject({ units: 28, actualUnits: 28, actualSpansWindow: true });
    const part = one([line({})], "2025-02-15", "2025-03-14"); // 14 days of February, March not billed
    expect(part).toMatchObject({ units: 14, actualDays: 14, windowDays: 28, actualSpansWindow: false });
  });

  it("flags estimated and actual separately", () => {
    const r = one([line({ estimated: true })], "2025-02-01", "2025-02-28");
    expect(r).toMatchObject({ units: 28, actualUnits: 0, estimatedUnits: 28, estimatedDays: 28, actualDays: 0, actualSpansWindow: false });
  });

  it("estimate, estimate, then an actual with a true-up: the span's units are the actual units, once", () => {
    const lines = [
      line({ from: "2025-02-01", to: "2025-02-28", quantity: 10, estimated: true }),
      line({ from: "2025-03-01", to: "2025-03-31", quantity: 10, estimated: true }),
      line({ from: "2025-02-01", to: "2025-04-30", quantity: 30 }), // actual over the whole span
      line({ type: "true_up", from: "2025-02-01", to: "2025-03-31", quantity: 0 }),
    ];
    const all = one(lines, "2025-02-01", "2025-04-30");
    expect(all.units).toBe(30);
    expect(all).toMatchObject({ estimatedUnits: 0, actualSpansWindow: true });
    expect(one(lines, "2025-02-01", "2025-02-28").units).toBeCloseTo(30 * (28 / 89), 2);
  });

  it("keeps both when no true-up line exists (scaling none bills only the remainder)", () => {
    const lines = [line({ quantity: 10, estimated: true }), line({ from: "2025-02-01", to: "2025-03-31", quantity: 20 })];
    expect(one(lines, "2025-02-01", "2025-03-31").units).toBe(30);
  });

  it("keeps an estimate that falls outside the true-up span", () => {
    const lines = [
      line({ from: "2025-02-01", to: "2025-02-28", quantity: 10, estimated: true }),
      line({ type: "true_up", from: "2025-03-01", to: "2025-03-31", quantity: 0 }),
    ];
    expect(one(lines, "2025-02-01", "2025-02-28").units).toBe(10);
  });

  it("separates accounts and rounds once per account", () => {
    const r = billedUnitsOver([line({ accountId: "b", quantity: 1, from: "2025-02-01", to: "2025-02-03" }), line({ accountId: "a", quantity: 1, from: "2025-02-01", to: "2025-02-03" })], "2025-02-01", "2025-02-02");
    expect(r.map((x) => [x.accountId, x.units])).toEqual([["a", 0.667], ["b", 0.667]]);
  });

  it("adds a correction's signed delta over its span (a credit note's is negative) without counting as an actual bill", () => {
    const original = line({ quantity: 28 });
    const down = line({ quantity: -8, correction: true });
    expect(one([original, down], "2025-02-01", "2025-02-28")).toMatchObject({ units: 20, actualUnits: 20, actualDays: 28, actualSpansWindow: true });
    // A correction alone (its original is not a bill we can see) adds units but covers no day.
    expect(one([down], "2025-02-01", "2025-02-28")).toMatchObject({ units: -8, actualDays: 0, actualSpansWindow: false });
    const up = line({ quantity: 14, correction: true });
    expect(one([original, up], "2025-02-01", "2025-02-14").units).toBe(21);
  });

  it("a correction on an actual span that trued up estimates leaves the estimates dropped", () => {
    const lines = [
      line({ from: "2025-02-01", to: "2025-02-28", quantity: 10, estimated: true }),
      line({ from: "2025-02-01", to: "2025-03-31", quantity: 30 }),
      line({ type: "true_up", from: "2025-02-01", to: "2025-02-28", quantity: 0 }),
      line({ from: "2025-02-01", to: "2025-03-31", quantity: 3, correction: true }),
    ];
    expect(one(lines, "2025-02-01", "2025-03-31")).toMatchObject({ units: 33, estimatedUnits: 0 });
  });
});
