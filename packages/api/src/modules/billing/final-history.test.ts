import { describe, expect, it } from "vitest";
import { finalHistory, type RunReading } from "./run-input";

const tz = "Africa/Nairobi";
const r = (over: Partial<RunReading>): RunReading => ({ id: "r", meterId: "m1", value: 100, readAt: new Date("2026-03-10T09:00:00Z"), purpose: "routine", kind: "actual", status: "valid", cleared: true, rolloverConfirmed: false, replacesReadingId: null, dialDigits: 5, ...over });

describe("finalHistory (B-12 baseline)", () => {
  it("uses the initial reading when there is no routine history", () => {
    expect(finalHistory([r({ purpose: "initial" })], "m1", "2026-06", tz)).toEqual([{ period: "2026-03", kind: "actual", dial: 100, flags: [] }]);
  });
  it("prefers routine history over the initial reading", () => {
    const h = finalHistory([r({ id: "i", purpose: "initial" }), r({ id: "a", value: 110, readAt: new Date("2026-04-10T09:00:00Z") })], "m1", "2026-06", tz);
    expect(h).toEqual([{ period: "2026-04", kind: "actual", dial: 110, flags: [] }]);
  });
  it("never takes an estimate, an uncleared or another meter's initial reading (I-5)", () => {
    expect(finalHistory([r({ purpose: "initial", kind: "estimate" })], "m1", "2026-06", tz)).toEqual([]);
    expect(finalHistory([r({ purpose: "initial", cleared: false })], "m1", "2026-06", tz)).toEqual([]);
    expect(finalHistory([r({ purpose: "initial", meterId: "m2" })], "m1", "2026-06", tz)).toEqual([]);
    expect(finalHistory([], "m1", "2026-06", tz)).toEqual([]);
  });
  it("an initial reading in the final bill's own month is no baseline", () => {
    expect(finalHistory([r({ purpose: "initial", readAt: new Date("2026-06-02T09:00:00Z") })], "m1", "2026-06", tz)).toEqual([]);
  });
  it("takes the newest initial reading (a re-installation), and its own month rules it out", () => {
    const old = r({ id: "o", purpose: "initial", value: 50, readAt: new Date("2026-01-10T09:00:00Z") });
    expect(finalHistory([old, r({ id: "n", purpose: "initial", value: 70, readAt: new Date("2026-04-10T09:00:00Z") })], "m1", "2026-06", tz)).toEqual([{ period: "2026-04", kind: "actual", dial: 70, flags: [] }]);
    expect(finalHistory([old, r({ id: "n", purpose: "initial", readAt: new Date("2026-06-03T09:00:00Z") })], "m1", "2026-06", tz)).toEqual([]);
  });
});
