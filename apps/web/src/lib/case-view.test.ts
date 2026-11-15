import { describe, expect, it } from "vitest";
import { assessedUnitsOf, backBillLines, emptyBackBillRow, parseAssessedUnits, takesAssessedUnits } from "./case-view";

describe("assessed units (R-02)", () => {
  it("is offered only for the two kinds NRW counts", () => {
    expect(takesAssessedUnits("illegal_consumption")).toBe(true);
    expect(takesAssessedUnits("terminated_but_consuming")).toBe(true);
    expect(takesAssessedUnits("unbilled_account")).toBe(false);
    expect(takesAssessedUnits("back_billing")).toBe(false);
  });
  it("parses cubic metres exactly, empty as none, and refuses the rest", () => {
    expect(parseAssessedUnits("")).toEqual({ ok: true, value: null });
    expect(parseAssessedUnits(" 42.5 ")).toEqual({ ok: true, value: 42.5 });
    expect(parseAssessedUnits("0")).toEqual({ ok: true, value: 0 });
    for (const bad of ["-1", "1,000", "1.2345", "abc", "1e3", "."]) expect(parseAssessedUnits(bad).ok).toBe(false);
  });
  it("reads what an event carries", () => {
    expect(assessedUnitsOf({ assessedUnits: 30 })).toBe(30);
    expect(assessedUnitsOf({ assessedUnits: "10.5" })).toBe(10.5);
    expect(assessedUnitsOf({ assessedUnits: -1 })).toBeNull();
    expect(assessedUnitsOf({ movedBy: 5 })).toBeNull();
    expect(assessedUnitsOf(null)).toBeNull();
  });
});

describe("back-billing lines", () => {
  it("turns typed money into minor units and totals exactly", () => {
    const result = backBillLines(
      [
        { description: "Bypass, March", amount: "1,250.50", serviceFrom: "2026-03-01", serviceTo: "2026-03-31" },
        { description: "Bypass, April", amount: "100", serviceFrom: "2026-04-01", serviceTo: "2026-04-30" },
      ],
      "KES",
    );
    expect(result).toEqual({
      ok: true,
      lines: [
        { description: "Bypass, March", amount: 125050n, serviceFrom: "2026-03-01", serviceTo: "2026-03-31" },
        { description: "Bypass, April", amount: 10000n, serviceFrom: "2026-04-01", serviceTo: "2026-04-30" },
      ],
      total: 135050n,
    });
  });
  it("names each problem by line", () => {
    const result = backBillLines([emptyBackBillRow, { description: "x", amount: "10", serviceFrom: "2026-05-02", serviceTo: "2026-05-01" }], "KES");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems).toContain("Line 1: say what it is for");
      expect(result.problems).toContain("Line 2: the service span ends before it starts");
    }
  });
  it("needs a line", () => {
    expect(backBillLines([], "KES")).toEqual({ ok: false, problems: ["Add at least one line"] });
  });
});
