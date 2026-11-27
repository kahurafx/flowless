import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assumedMilli, assumedMilliExact, bulkCoverage, computeBalance, daysInWindow, formatMilli, formatScaled4, scaledRatio, toMilli, type EngineAccount, type EngineBulkMeter, type EngineInput } from "./balance-engine";

const win = { from: "2026-10-01", to: "2026-10-31" }; // 31 days
const meter = (over: Partial<EngineBulkMeter> = {}): EngineBulkMeter => ({ meterId: "m1", direction: "inlet", volume: 1000, coveredDays: 31, servicePointId: "sp1", installed: true, flags: [], ...over });
const billed = (actual: number, over: Partial<NonNullable<EngineAccount["billed"]>> = {}) => ({ actualUnits: actual, estimatedUnits: 0, actualSpansWindow: true, actualDays: 31, estimatedDays: 0, ...over });
let n = 0;
const account = (over: Partial<EngineAccount> = {}): EngineAccount => ({ accountId: `a${++n}`, categoryCode: "dom", metered: true, pointsInDma: 1, pointsTotal: 1, billed: billed(10), ...over });
const input = (over: Partial<EngineInput> = {}): EngineInput => ({ window: win, bulkMeters: [meter()], billingLicensed: true, accounts: [], assumedPerMonth: {}, unknownAssumedCodes: [], minimumShare: 0.8, assumptionHeavyShare: 0.5, ...over });

describe("number helpers", () => {
  it("formats milli volumes and scaled ratios", () => {
    expect(formatMilli(12_500)).toBe("12.500");
    expect(formatMilli(-1_005)).toBe("-1.005");
    expect(formatMilli(7)).toBe("0.007");
    expect(formatScaled4(123_456)).toBe("12.3456");
    expect(formatScaled4(-50_000)).toBe("-5.0000");
  });
  it("rounds ratios half away from zero, exactly", () => {
    expect(scaledRatio(1, 3, 1_000_000)).toBe(333_333);
    expect(scaledRatio(2, 3, 1_000_000)).toBe(666_667);
    expect(scaledRatio(-1, 8, 100)).toBe(-13);
    expect(scaledRatio(900_000_000_000_000, 1_000_000_000_000_000, 1_000_000)).toBe(900_000);
  });
});

describe("computeBalance (R-01)", () => {
  it("nets the outlets off the inlets and takes the remainder as NRW", () => {
    const r = computeBalance(input({ bulkMeters: [meter({ volume: 1200 }), meter({ meterId: "m2", servicePointId: "sp2", direction: "outlet", volume: 200 })], accounts: [account({ billed: billed(700) }), account({ billed: billed(100) })] }));
    expect(r).toMatchObject({ systemInputInlet: 1_200_000, systemInputOutlet: 200_000, netInput: 1_000_000, billedMeteredActual: 800_000, billedAuthorisedTotal: 800_000, nrwVolume: 200_000, status: "ok" });
    expect(r.nrwPercentScaled).toBe(200_000); // 20.0000 %
    expect(formatScaled4(r.nrwPercentScaled!)).toBe("20.0000");
    expect(r.coverageScaled).toBe(10_000);
  });

  it("keeps estimated billing apart from actual and flags it", () => {
    const r = computeBalance(input({ accounts: [account({ billed: billed(300, { estimatedUnits: 50, estimatedDays: 5, actualDays: 26, actualSpansWindow: false }) }), account({ billed: billed(400) })] }));
    expect(r).toMatchObject({ billedMeteredActual: 700_000, billedEstimated: 50_000, billedAuthorisedTotal: 750_000, accountsWithActualSpan: 1 });
    expect(r.flags).toContain("estimated_billing");
    expect(r.status).toBe("low_coverage"); // 1 of 2 accounts spans the window, below 0.8
  });

  it("assumes consumption for an unmetered account with no bill, labelled and prorated", () => {
    const flat = account({ metered: false, billed: null, categoryCode: "flat" });
    const r = computeBalance(input({ accounts: [account({ billed: billed(900) }), flat], assumedPerMonth: { flat: 31 }, minimumShare: 0.5 }));
    expect(r.billedAssumed).toBe(31_000); // the whole of a 31-day month
    expect(r).toMatchObject({ accountsAssumed: 1, billedAuthorisedTotal: 931_000, status: "ok" });
    expect(r.flags).toContain("assumed_consumption");
    expect(r.assumedByCategory).toEqual([{ code: "flat", accounts: 1, unitsPerMonth: 31, milli: 31_000 }]);
  });

  it("counts an assumed account as covered, and keeps the actual-only share as a second figure", () => {
    const flat = (n: number) => Array.from({ length: n }, () => account({ metered: false, billed: null, categoryCode: "flat" }));
    // 2 billed actual + 8 flat-rate: the actual-only share is 20 percent, the coverage 100 percent.
    const r = computeBalance(input({ bulkMeters: [meter({ volume: 5000 })], accounts: [account({ billed: billed(100) }), account({ billed: billed(100) }), ...flat(8)], assumedPerMonth: { flat: 10 } }));
    expect(r).toMatchObject({ accountsTotal: 10, accountsWithActualSpan: 2, accountsAssumed: 8, coverageScaled: 10_000, actualShareScaled: 2_000, status: "ok" });
    expect(r.flags).not.toContain("low_coverage");
  });

  it("an estimated-only, unbilled metered or uncategorised account still lowers coverage", () => {
    const estimatedOnly = account({ metered: true, billed: { actualUnits: 0, estimatedUnits: 7, actualSpansWindow: false, actualDays: 0, estimatedDays: 31 } });
    const unbilledMetered = account({ metered: true, billed: null });
    const uncategorised = account({ metered: false, billed: null, categoryCode: null });
    const assumed = account({ metered: false, billed: null, categoryCode: "flat" });
    const r = computeBalance(input({ accounts: [account(), assumed, estimatedOnly, unbilledMetered, uncategorised], assumedPerMonth: { flat: 10 } }));
    expect(r.coverageScaled).toBe(4_000); // the billed one and the assumed one, of five
    expect(r.actualShareScaled).toBe(2_000);
    expect(r.status).toBe("low_coverage");
    expect(r.flags).toEqual(expect.arrayContaining(["low_coverage", "metered_account_unbilled", "category_without_assumption"]));
  });

  it("flags assumption_heavy when assumed consumption is strictly more than the threshold share of the billed authorised volume", () => {
    const flat = account({ metered: false, billed: null, categoryCode: "flat" });
    const volume = (assumedPerMonth: number, heavy = 0.5) => computeBalance(input({ accounts: [account({ billed: billed(31) }), flat], assumedPerMonth: { flat: assumedPerMonth }, assumptionHeavyShare: heavy }));
    expect(volume(31).flags).not.toContain("assumption_heavy"); // exactly half is not more than half
    expect(volume(32).flags).toContain("assumption_heavy");
    expect(volume(31, 0.4).flags).toContain("assumption_heavy");
    expect(volume(0).flags).not.toContain("assumption_heavy");
  });

  it("with nothing authorised the threshold applies to the accounts instead", () => {
    const flat = account({ metered: false, billed: null, categoryCode: "flat" });
    const r = computeBalance(input({ accounts: [flat], assumedPerMonth: { flat: 0 }, assumptionHeavyShare: 0.5 }));
    expect(r.billedAuthorisedTotal).toBe(0);
    expect(r.flags).toContain("assumption_heavy");
  });

  it("never assumes when an actual or estimated bill exists, nor for a metered account", () => {
    const withActual = account({ metered: false, billed: billed(5), categoryCode: "flat" });
    const withEstimate = account({ metered: false, categoryCode: "flat", billed: { actualUnits: 0, estimatedUnits: 7, actualSpansWindow: false, actualDays: 0, estimatedDays: 31 } });
    const meteredUnbilled = account({ metered: true, billed: null, categoryCode: "flat" });
    const r = computeBalance(input({ accounts: [withActual, withEstimate, meteredUnbilled], assumedPerMonth: { flat: 100 } }));
    expect(r.billedAssumed).toBe(0);
    expect(r.billedMeteredActual).toBe(5_000);
    expect(r.billedEstimated).toBe(7_000);
    expect(r.flags).toContain("metered_account_unbilled");
  });

  it("leaves an unmetered account of a category with no assumption unmeasured and says so", () => {
    const r = computeBalance(input({ accounts: [account({ metered: false, billed: null, categoryCode: "kiosk" }), account()], assumedPerMonth: { flat: 10 } }));
    expect(r.billedAssumed).toBe(0);
    expect(r.flags).toContain("category_without_assumption");
  });

  it("reports negative NRW as it is, never clamped", () => {
    const r = computeBalance(input({ bulkMeters: [meter({ volume: 100 })], accounts: [account({ billed: billed(150) })], minimumShare: 0 }));
    expect(r).toMatchObject({ status: "negative", nrwVolume: -50_000, nrwPercentScaled: -500_000 });
    expect(formatScaled4(r.nrwPercentScaled!)).toBe("-50.0000");
    expect(r.flags).toContain("negative_balance");
  });

  it("flags low coverage but still shows the percent", () => {
    const r = computeBalance(input({ accounts: [account({ billed: billed(10) }), account({ billed: billed(10, { actualSpansWindow: false, actualDays: 10 }) }), account({ billed: null })] }));
    expect(r.status).toBe("low_coverage");
    expect(r.nrwPercentScaled).not.toBeNull();
    expect(r.coverageScaled).toBe(3_333);
    expect(r.flags).toEqual(expect.arrayContaining(["low_coverage", "metered_account_unbilled"]));
  });

  it("is incomplete, with no percent, without a bulk meter, an inlet, or full readings", () => {
    const some = [account()];
    expect(computeBalance(input({ bulkMeters: [], accounts: some }))).toMatchObject({ status: "incomplete", nrwVolume: null, nrwPercentScaled: null, flags: expect.arrayContaining(["no_bulk_meter"]) });
    expect(computeBalance(input({ bulkMeters: [meter({ direction: "outlet" })], accounts: some })).flags).toContain("no_inlet");
    const part = computeBalance(input({ bulkMeters: [meter({ coveredDays: 20, flags: ["stale"] })], accounts: some }));
    expect(part).toMatchObject({ status: "incomplete", nrwPercentScaled: null });
    expect(part.flags).toEqual(expect.arrayContaining(["bulk_incomplete", "bulk_stale"]));
    // A partly measured system input is not the system input: unavailable, never a figure or a 0 in its place.
    expect(part).toMatchObject({ systemInputInlet: null, systemInputOutlet: null, netInput: null });
  });

  it("states no volume for a missing input, and keeps a measured zero (U-953)", () => {
    const unread = meter({ volume: 0, coveredDays: 0, flags: ["no_actual_reading"] });
    for (const bulkMeters of [[], [unread], [meter({ direction: "outlet" })]]) {
      expect(computeBalance(input({ bulkMeters, accounts: [account()] }))).toMatchObject({ systemInputInlet: null, systemInputOutlet: null, netInput: null, billedMeteredActual: 10_000 });
    }
    expect(computeBalance(input({ bulkMeters: [meter({ volume: 0 })], accounts: [account()] }))).toMatchObject({ systemInputInlet: 0, systemInputOutlet: 0, netInput: 0 });
    expect(computeBalance(input({ accounts: [account({ billed: billed(0) })] }))).toMatchObject({ billedMeteredActual: 0, billedAuthorisedTotal: 0 });
    expect(computeBalance(input({ accounts: [] }))).toMatchObject({ netInput: 1_000_000, billedMeteredActual: null, billedEstimated: null, billedAssumed: null, billedAuthorisedTotal: null });
    expect(computeBalance(input({ billingLicensed: false, accounts: [account({ metered: false, billed: null, categoryCode: "flat" })], assumedPerMonth: { flat: 10 } }))).toMatchObject({
      billedMeteredActual: null,
      billedEstimated: null,
      billedAssumed: 10_000,
      billedAuthorisedTotal: null,
      coverageScaled: null,
      actualShareScaled: null,
    });
  });

  it("is incomplete without Billing, with no accounts, or with no net input", () => {
    expect(computeBalance(input({ billingLicensed: false, accounts: [account({ billed: null })] }))).toMatchObject({ status: "incomplete", flags: expect.arrayContaining(["billing_unlicensed"]) });
    expect(computeBalance(input({ accounts: [] }))).toMatchObject({ status: "incomplete", flags: expect.arrayContaining(["no_accounts"]) });
    const zero = computeBalance(input({ bulkMeters: [meter({ volume: 0 })], accounts: [account()] }));
    expect(zero).toMatchObject({ status: "incomplete", nrwVolume: null });
    expect(zero.flags).toContain("zero_net_input");
  });

  it("covers the window with a meter and its successor at one point, and ignores a spare and a retired meter's stale flag", () => {
    const old = meter({ meterId: "old", coveredDays: 20, volume: 600, installed: false, flags: ["stale"] });
    const next = meter({ meterId: "new", coveredDays: 11, volume: 400 });
    const spare = meter({ meterId: "spare", servicePointId: null, coveredDays: 0, volume: 0, installed: false, flags: ["no_actual_reading"] });
    expect(bulkCoverage([old, next, spare], 31)).toEqual({ complete: true, hasInlet: true, points: 1 });
    const r = computeBalance(input({ bulkMeters: [old, next, spare], accounts: [account({ billed: billed(900) })] }));
    expect(r).toMatchObject({ status: "ok", netInput: 1_000_000 });
    expect(r.flags).toEqual([]);
  });

  it("counts an account with points in two DMAs once, by its share of points", () => {
    const split = account({ pointsInDma: 1, pointsTotal: 2, billed: billed(100) });
    const r = computeBalance(input({ accounts: [split] }));
    expect(r.billedMeteredActual).toBe(50_000);
    expect(r.flags).toContain("multi_dma_account");
  });

  it("flags assumed categories that Tariffs does not know", () => {
    expect(computeBalance(input({ accounts: [account()], unknownAssumedCodes: ["old"] })).flags).toContain("unknown_assumed_category");
  });
});

describe("assumed consumption", () => {
  it("is a whole month's units over a whole month, and a day's share over a day", () => {
    expect(assumedMilli(30, "2026-11-01", "2026-11-30")).toBe(30_000);
    expect(assumedMilli(31, "2026-10-01", "2026-10-01")).toBe(1_000);
    // across a month boundary each day takes its own month's length
    expect(assumedMilli(30, "2026-10-31", "2026-11-01")).toBe(Math.round(30_000 / 31 + 30_000 / 30));
  });
});

const dayOf = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);

describe("properties", () => {
  it("assumed consumption is additive over any split of a window", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 700 }), fc.integer({ min: 1, max: 120 }), fc.integer({ min: 0, max: 119 }), fc.integer({ min: 0, max: 5_000 }), (start, len, cut0, perMonth) => {
        const cut = Math.min(cut0, len - 1);
        const whole = assumedMilliExact(perMonth, dayOf(start), dayOf(start + len - 1));
        const parts = assumedMilliExact(perMonth, dayOf(start), dayOf(start + cut)) + (cut + 1 < len ? assumedMilliExact(perMonth, dayOf(start + cut + 1), dayOf(start + len - 1)) : 0);
        expect(Math.abs(whole - parts)).toBeLessThan(1e-6);
        // rounded once per piece: within one milli per piece
        const rounded = assumedMilli(perMonth, dayOf(start), dayOf(start + cut)) + (cut + 1 < len ? assumedMilli(perMonth, dayOf(start + cut + 1), dayOf(start + len - 1)) : 0);
        expect(Math.abs(rounded - assumedMilli(perMonth, dayOf(start), dayOf(start + len - 1)))).toBeLessThanOrEqual(1);
      }),
    );
  });

  const volumes = fc.array(fc.tuple(fc.constantFrom("inlet" as const, "outlet" as const), fc.integer({ min: 0, max: 5_000_000 })), { minLength: 1, maxLength: 6 });
  it("net input is inlets minus outlets, and NRW plus authorised consumption is the net input", () => {
    fc.assert(
      fc.property(volumes, fc.array(fc.integer({ min: 0, max: 400_000 }), { minLength: 1, maxLength: 20 }), (ms, bills) => {
        const bulk = ms.map(([direction, milli], i) => meter({ meterId: `m${i}`, servicePointId: `sp${i}`, direction, volume: milli / 1000 }));
        const accounts = bills.map((b) => account({ billed: billed(b / 1000) }));
        const r = computeBalance(input({ bulkMeters: bulk, accounts, minimumShare: 0 }));
        const inlet = ms.filter(([d]) => d === "inlet").reduce((s, [, v]) => s + v, 0);
        const outlet = ms.filter(([d]) => d === "outlet").reduce((s, [, v]) => s + v, 0);
        expect(r.netInput).toBe(ms.some(([d]) => d === "inlet") ? inlet - outlet : null);
        expect(r.billedAuthorisedTotal).toBe(r.billedMeteredActual! + r.billedEstimated! + r.billedAssumed!);
        if (r.nrwVolume !== null) expect(r.nrwVolume + r.billedAuthorisedTotal!).toBe(r.netInput);
        if (r.status === "negative") expect(r.nrwVolume!).toBeLessThan(0);
      }),
    );
  });

  it("a flat account is assumed only when nothing is billed for it: adding an actual bill removes exactly its assumption", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2_000 }), fc.integer({ min: 0, max: 100_000 }), (perMonth, actualMilli) => {
        const without = computeBalance(input({ accounts: [account({ metered: false, billed: null, categoryCode: "flat" })], assumedPerMonth: { flat: perMonth }, minimumShare: 0 }));
        const withActual = computeBalance(input({ accounts: [account({ metered: false, billed: billed(actualMilli / 1000), categoryCode: "flat" })], assumedPerMonth: { flat: perMonth }, minimumShare: 0 }));
        expect(without.billedAssumed).toBe(31 * 0 + assumedMilli(perMonth, win.from, win.to));
        expect(withActual.billedAssumed).toBe(0);
        expect(withActual.billedAuthorisedTotal).toBe(actualMilli);
      }),
    );
  });

  it("an account is never counted twice: its units appear once however its points are split across DMAs", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 6 }), fc.integer({ min: 1, max: 6 }), fc.integer({ min: 0, max: 1_000_000 }), (inA, inB, milli) => {
        const total = inA + inB;
        const a = computeBalance(input({ accounts: [account({ pointsInDma: inA, pointsTotal: total, billed: billed(milli / 1000) })], minimumShare: 0 }));
        const b = computeBalance(input({ accounts: [account({ pointsInDma: inB, pointsTotal: total, billed: billed(milli / 1000) })], minimumShare: 0 }));
        expect(Math.abs(a.billedMeteredActual! + b.billedMeteredActual! - milli)).toBeLessThanOrEqual(1);
      }),
    );
  });

  it("window length and toMilli behave", () => {
    expect(daysInWindow("2026-02-01", "2026-02-28")).toBe(28);
    expect(toMilli(1.25)).toBe(1250);
  });
});
