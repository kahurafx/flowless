import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compareReadings, type ComparisonInput, type DisagreementConfig } from "./disagreement-math";

const config: DisagreementConfig = { toleranceUnits: 2, tolerancePercent: 10, historyIntervals: 3, highFactor: 3 };
const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n, 8));
/** Readings 30 days apart at 10 units a day: 0, 300, 600, 900 on days 0, 30, 60, 90; the baseline is day 90. */
const history = [
  { value: 600, readAt: day(60) },
  { value: 300, readAt: day(30) },
  { value: 0, readAt: day(0) },
];
const baseline = { value: 900, readAt: day(90) };
const input = (staff: [number, number], customer: [number, number], over: Partial<ComparisonInput> = {}): ComparisonInput => ({
  staff: { value: staff[0], readAt: day(staff[1]) },
  customer: { value: customer[0], readAt: day(customer[1]) },
  baseline,
  history,
  config,
  ...over,
});

describe("customer reading against the meter reader's", () => {
  it("raises a disagreement when the technician reads 1007 and the customer 1001 on the same day (neither is flagged by validation)", () => {
    const c = compareReadings(input([1007, 120], [1001, 120]));
    expect(c).toMatchObject({ agree: false, reason: "lower", difference: -6 });
    expect(c.plausibility).toEqual({ staff: "ok", customer: "ok" });
  });

  it("does not disagree when the customer reads higher by plausible usage over the days between", () => {
    // 3 days at 10 a day is 30 more; the customer reads 28 more.
    const c = compareReadings(input([1200, 120], [1228, 123]));
    expect(c).toMatchObject({ agree: true, reason: "plausible_usage", difference: 28, elapsedDays: 3 });
    expect(c.averageDaily).toBeCloseTo(10);
    expect(c.expectedUsage).toBeCloseTo(30);
  });

  it("disagrees when the customer is higher than the days between can explain", () => {
    expect(compareReadings(input([1200, 120], [1260, 123]))).toMatchObject({ agree: false, reason: "excess" });
  });

  it("lets the customer read earlier and lower than the technician", () => {
    // The customer looked at the dial on day 110, the technician on day 120: 100 units later at 10 a day.
    expect(compareReadings(input([1100, 120], [1000, 110]))).toMatchObject({ agree: true, reason: "plausible_usage", elapsedDays: -10 });
    // An earlier customer reading that is higher than the later technician one cannot be.
    expect(compareReadings(input([1100, 120], [1150, 110]))).toMatchObject({ agree: false, reason: "lower" });
  });

  it("agrees within the tolerance, including a small drop", () => {
    expect(compareReadings(input([1000, 120], [1002, 120]))).toMatchObject({ agree: true, reason: "within_tolerance" });
    expect(compareReadings(input([1000, 120], [998, 120]))).toMatchObject({ agree: true, reason: "within_tolerance" });
    expect(compareReadings(input([1000, 120], [997, 120]))).toMatchObject({ agree: false, reason: "lower" });
  });

  it("with no history, judges only readings less than a day apart", () => {
    const bare = { baseline: null, history: [] };
    expect(compareReadings(input([100, 5], [140, 5], bare))).toMatchObject({ agree: false, reason: "excess", averageDaily: null, allowedGap: null });
    expect(compareReadings(input([100, 5], [140, 9], bare))).toMatchObject({ agree: true, reason: "no_history" });
    expect(compareReadings(input([100, 5], [90, 9], bare))).toMatchObject({ agree: false, reason: "lower" });
    expect(compareReadings(input([100, 5], [90, 9], bare)).plausibility).toEqual({ staff: "unknown", customer: "unknown" });
  });

  it("says what each reading implies since the baseline and how plausible it is", () => {
    const c = compareReadings(input([1200, 120], [1500, 120]));
    expect(c.implied).toEqual({ staff: 300, customer: 600 });
    expect(c.plausibility.staff).toBe("ok");
    expect(compareReadings(input([1200, 120], [9400, 120])).plausibility.customer).toBe("high");
    expect(compareReadings(input([1200, 120], [800, 120])).plausibility.customer).toBe("below_baseline");
  });

  describe("properties", () => {
    const configs = fc.record({ toleranceUnits: fc.integer({ min: 0, max: 20 }), tolerancePercent: fc.integer({ min: 0, max: 100 }), historyIntervals: fc.constant(3), highFactor: fc.constant(3) });
    const readings = fc.record({ staff: fc.integer({ min: 900, max: 5000 }), customer: fc.integer({ min: 900, max: 5000 }), dayStaff: fc.integer({ min: 91, max: 200 }), dayCustomer: fc.integer({ min: 91, max: 200 }) });
    const build = (r: { staff: number; customer: number; dayStaff: number; dayCustomer: number }, c: DisagreementConfig) => input([r.staff, r.dayStaff], [r.customer, r.dayCustomer], { config: c });

    it("a reading below the earlier one by more than the tolerance always disagrees", () => {
      fc.assert(
        fc.property(configs, readings, (c, r) => {
          const out = compareReadings(build(r, c));
          const [early, late] = r.dayCustomer >= r.dayStaff ? [r.staff, r.customer] : [r.customer, r.staff];
          if (late < early - c.toleranceUnits) expect(out).toMatchObject({ agree: false, reason: "lower" });
        }),
      );
    });

    it("more days between the readings never turns an agreeing pair into a disagreeing one", () => {
      fc.assert(
        fc.property(configs, fc.integer({ min: 0, max: 400 }), fc.integer({ min: 0, max: 60 }), fc.integer({ min: 1, max: 60 }), (c, gap, days, extra) => {
          const at = (d: number) => input([1000, 100], [1000 + gap, 100 + d], { config: c });
          if (compareReadings(at(days)).agree) expect(compareReadings(at(days + extra)).agree).toBe(true);
        }),
      );
    });

    it("a wider tolerance never turns an agreeing pair into a disagreeing one", () => {
      fc.assert(
        fc.property(configs, readings, fc.integer({ min: 0, max: 10 }), fc.integer({ min: 0, max: 50 }), (c, r, plusUnits, plusPercent) => {
          const wider = { ...c, toleranceUnits: c.toleranceUnits + plusUnits, tolerancePercent: c.tolerancePercent + plusPercent };
          if (compareReadings(build(r, c)).agree) expect(compareReadings(build(r, wider)).agree).toBe(true);
        }),
      );
    });

    it("the verdict does not change when every value on the dial moves by the same amount", () => {
      fc.assert(
        fc.property(configs, readings, fc.integer({ min: 0, max: 5000 }), (c, r, shift) => {
          const shifted = input([r.staff + shift, r.dayStaff], [r.customer + shift, r.dayCustomer], {
            config: c,
            baseline: { ...baseline, value: baseline.value + shift },
            history: history.map((h) => ({ ...h, value: h.value + shift })),
          });
          expect(compareReadings(shifted).agree).toBe(compareReadings(build(r, c)).agree);
        }),
      );
    });

    it("equal readings always agree", () => {
      fc.assert(fc.property(configs, readings, (c, r) => { expect(compareReadings(build({ ...r, customer: r.staff, dayCustomer: r.dayStaff }, c)).agree).toBe(true); }));
    });

    it("the difference is the customer's value minus the technician's, whatever the order in time", () => {
      fc.assert(fc.property(configs, readings, (c, r) => { expect(compareReadings(build(r, c)).difference).toBe(r.customer - r.staff); }));
    });
  });
});
