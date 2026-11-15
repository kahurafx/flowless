import { describe, expect, it } from "vitest";
import { monthsBilling, statusSegments, type StatusState } from "./billable-months";

const NEW: StatusState = { commercial: "NEW", service: "DISCONNECTED" };
const ACTIVE: StatusState = { commercial: "ACTIVE", service: "CONNECTED" };
const OFF: StatusState = { commercial: "ACTIVE", service: "DISCONNECTED" };
const d = (iso: string) => new Date(`${iso}T00:00:00Z`);
const bounds = ["2025-01", "2025-02", "2025-03", "2025-04"].map((month, i) => ({ month, start: Date.UTC(2025, i, 1), end: Date.UTC(2025, i + 1, 1) }));
const bills = (s: StatusState) => s.commercial === "ACTIVE" && s.service === "CONNECTED";
const months = (opened: string, current: StatusState, commands: { at: string; before: StatusState; to: StatusState }[]) =>
  [...monthsBilling(statusSegments(d(opened), current, commands.map((c) => ({ at: d(c.at), before: c.before, ...c.to }))), bounds, bills)];

describe("billing months from the status history (C-04)", () => {
  it("no log: the current state since opening", () => {
    expect(months("2025-02-10", ACTIVE, [])).toEqual(["2025-02", "2025-03", "2025-04"]);
    expect(months("2025-02-10", NEW, [])).toEqual([]);
  });
  it("before activation nothing; the activation month counts", () => {
    expect(months("2025-01-01", ACTIVE, [{ at: "2025-03-15", before: NEW, to: ACTIVE }])).toEqual(["2025-03", "2025-04"]);
  });
  it("a month with any active instant counts; a month wholly off does not", () => {
    const log = [
      { at: "2025-01-01", before: NEW, to: ACTIVE },
      { at: "2025-02-10", before: ACTIVE, to: OFF },
      { at: "2025-04-05", before: OFF, to: ACTIVE },
    ];
    expect(months("2025-01-01", ACTIVE, log)).toEqual(["2025-01", "2025-02", "2025-04"]);
  });
  it("the first month is the one the account was opened in, never earlier", () => {
    expect(months("2025-03-31", ACTIVE, [])).toEqual(["2025-03", "2025-04"]);
  });
});
