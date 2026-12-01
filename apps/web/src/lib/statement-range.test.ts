import { describe, expect, it } from "vitest";
import { staffStatementQuery, statementRange } from "./statement-range";

describe("statementRange (B-17, NF-33)", () => {
  it("takes either date, both or neither, and reads empty form fields as not given", () => {
    expect(statementRange(undefined, undefined)).toEqual({ problem: null });
    expect(statementRange("", "")).toEqual({ problem: null });
    expect(statementRange("2026-03-01", "")).toEqual({ from: "2026-03-01", problem: null });
    expect(statementRange(undefined, "2026-03-31")).toEqual({ to: "2026-03-31", problem: null });
    expect(statementRange("2026-03-31", "2026-03-31")).toEqual({ from: "2026-03-31", to: "2026-03-31", problem: null });
  });

  it.each(["2026-02-30", "2025-02-29", "0000-01-01", "20260-01-01", "01/03/2026", "yesterday"])("refuses %s rather than showing every date", (bad) => {
    expect(statementRange(bad, undefined)).toEqual({ problem: "date" });
    expect(statementRange("2026-01-01", bad)).toEqual({ problem: "date" });
  });

  it("refuses a repeated parameter", () => {
    expect(statementRange(["2026-01-01", "2026-02-01"], undefined)).toEqual({ problem: "date" });
  });

  it("refuses a start after the end", () => {
    expect(statementRange("2026-04-01", "2026-03-31")).toEqual({ from: "2026-04-01", to: "2026-03-31", problem: "order" });
  });

  it("writes the staff query only for the dates set", () => {
    expect(staffStatementQuery({})).toBe("");
    expect(staffStatementQuery({ from: "2026-01-01" })).toBe("?statementFrom=2026-01-01");
    expect(staffStatementQuery({ from: "2026-01-01", to: "2026-02-01" })).toBe("?statementFrom=2026-01-01&statementTo=2026-02-01");
  });
});
