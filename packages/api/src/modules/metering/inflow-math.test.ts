import { describe, expect, it } from "vitest";
import { daysIn, inflowOver, netInflow, type InflowReading } from "./inflow-math";

const r = (day: string, units: number | null, extra: Partial<InflowReading> = {}): InflowReading => ({ day, units, purpose: "routine", hasPrevious: true, ...extra });
const first = (day: string): InflowReading => r(day, null, { purpose: "initial", hasPrevious: false });

describe("inflowOver (R-01)", () => {
  it("takes the whole span when the readings line up with the window", () => {
    // read at the end of 31 Jan and 28 Feb: 280 units for the 28 days of February
    const x = inflowOver([first("2026-01-31"), r("2026-02-28", 280)], "2026-02-01", "2026-02-28");
    expect(x).toMatchObject({ volume: 280, coveredDays: 28, windowDays: 28, spanFrom: "2026-01-31", spanTo: "2026-02-28", flags: [] });
  });

  it("pro-rates per day when the window is inside, or only partly over, a span", () => {
    expect(inflowOver([first("2026-01-31"), r("2026-03-02", 300)], "2026-02-01", "2026-02-10").volume).toBe(100); // 30 days, 10 a day
    const half = inflowOver([first("2026-01-31"), r("2026-02-10", 100), r("2026-02-20", 50)], "2026-02-06", "2026-02-15");
    // 5 days of the first span (10 a day) + 5 days of the second (5 a day)
    expect(half.volume).toBe(75);
    expect(half.coveredDays).toBe(10);
  });

  it("adds spans across several readings and rounds once", () => {
    // spans (1,4] and (4,7]: window 2..6 takes all 3 days of the first and 2 of the second
    const x = inflowOver([first("2026-01-01"), r("2026-01-04", 10), r("2026-01-07", 10)], "2026-01-02", "2026-01-06");
    expect(x.volume).toBe(16.667);
  });

  it("counts a rolled-over reading through its units and does not treat an unconfirmed drop as zero", () => {
    // the wrap is already in `units` (previous 99,950, now 20 on a 5-digit dial = 70)
    expect(inflowOver([first("2026-01-01"), r("2026-01-11", 70)], "2026-01-02", "2026-01-11").volume).toBe(70);
    const drop = inflowOver([r("2026-01-01", 5), r("2026-01-11", null)], "2026-01-02", "2026-01-11");
    expect(drop.volume).toBe(0);
    expect(drop.flags).toContain("unconfirmed_drop");
    expect(drop.coveredDays).toBe(0);
  });

  it("bounds a meter change: the old meter's series ends with its final reading, the new one starts at its initial reading", () => {
    const old = inflowOver([first("2026-02-01"), r("2026-02-10", 90, { purpose: "final" })], "2026-02-01", "2026-02-20");
    const next = inflowOver([first("2026-02-10"), r("2026-02-20", 100)], "2026-02-01", "2026-02-20");
    expect(old.volume + next.volume).toBe(190);
    expect(old.flags).toContain("stale");
    expect(next.flags).toContain("starts_late");
  });

  it("flags no reading, one reading and a stale series", () => {
    expect(inflowOver([], "2026-02-01", "2026-02-28")).toMatchObject({ volume: 0, flags: ["no_actual_reading"], spanFrom: null });
    expect(inflowOver([first("2026-02-10")], "2026-02-01", "2026-02-28").flags).toContain("single_reading");
    const stale = inflowOver([first("2026-01-01"), r("2026-02-14", 44)], "2026-02-01", "2026-02-28");
    expect(stale.flags).toEqual(["stale"]);
    expect(stale.coveredDays).toBe(14);
  });

  it("gives a same-day pair as that one day", () => {
    expect(inflowOver([first("2026-02-05"), r("2026-02-05", 4)], "2026-02-05", "2026-02-05").volume).toBe(4);
  });
});

describe("netInflow", () => {
  it("is inlets minus outlets", () => {
    expect(netInflow([{ direction: "inlet", volume: 1000 }, { direction: "inlet", volume: 500 }, { direction: "outlet", volume: 300.5 }])).toBe(1199.5);
    expect(netInflow([])).toBe(0);
  });
  it("counts the days of a window inclusive", () => expect(daysIn("2026-02-01", "2026-02-28")).toBe(28));
});
