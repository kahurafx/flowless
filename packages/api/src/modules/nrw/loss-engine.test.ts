import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { computeLosses, percentOf, type LossInput } from "./loss-engine";

const base = (over: Partial<LossInput> = {}): LossInput => ({
  nrwVolume: 300_000,
  billedMeteredActual: 500_000,
  billedAuthorisedTotal: 600_000,
  billingLicensed: true,
  meterUnderRegistrationPercent: null,
  dataHandlingErrorPercent: null,
  cases: [],
  inspectionFindings: null,
  leakJobs: null,
  meteredUnbilledAccounts: 0,
  ...over,
});
const by = (f: ReturnType<typeof computeLosses>, code: string) => f.components.find((c) => c.code === code)!;

describe("loss components (R-02)", () => {
  it("shows every component as unavailable with no data, and real losses are the whole NRW volume", () => {
    const f = computeLosses(base());
    for (const code of ["unauthorised_consumption", "meter_inaccuracy", "data_handling", "unbilled_metered"]) {
      expect(by(f, code)).toMatchObject({ status: "unavailable", volume: null });
    }
    expect(by(f, "real_losses")).toMatchObject({ status: "estimated", volume: 300_000 });
    expect(f.apparentTotal).toBe(0);
    expect(f.apparentUnavailable).toHaveLength(4);
    expect(f.negativeReal).toBe(false);
  });

  it("an explicit zero percent is a stated zero, null is not set", () => {
    const f = computeLosses(base({ meterUnderRegistrationPercent: 0, dataHandlingErrorPercent: null }));
    expect(by(f, "meter_inaccuracy")).toMatchObject({ status: "assumed", volume: 0 });
    expect(by(f, "data_handling")).toMatchObject({ status: "unavailable", volume: null });
  });

  it("is unavailable, not zero, when there is no billed consumption to take a percent of", () => {
    const f = computeLosses(base({ nrwVolume: null, billedMeteredActual: null, billedAuthorisedTotal: null, meterUnderRegistrationPercent: 2, dataHandlingErrorPercent: 1 }));
    for (const code of ["meter_inaccuracy", "data_handling"]) expect(by(f, code)).toMatchObject({ status: "unavailable", volume: null });
  });

  it("applies the percents to the right bases", () => {
    const f = computeLosses(base({ meterUnderRegistrationPercent: 2, dataHandlingErrorPercent: 1.5 }));
    expect(by(f, "meter_inaccuracy").volume).toBe(10_000); // 2% of 500
    expect(by(f, "data_handling").volume).toBe(9_000); // 1.5% of 600
    expect(by(f, "real_losses").volume).toBe(300_000 - 19_000);
  });

  it("takes unauthorised consumption from assessed units only when every case has them", () => {
    const all = computeLosses(base({ cases: [{ caseId: "a", assessedUnits: 12.5 }, { caseId: "b", assessedUnits: 7 }] }));
    expect(by(all, "unauthorised_consumption")).toMatchObject({ status: "estimated", volume: 19_500 });
    const part = computeLosses(base({ cases: [{ caseId: "a", assessedUnits: 12.5 }, { caseId: "b", assessedUnits: null }] }));
    expect(by(part, "unauthorised_consumption")).toMatchObject({ status: "unavailable", volume: null });
    expect(by(part, "unauthorised_consumption").detail).toMatchObject({ cases: 2, casesWithoutVolume: 1 });
    expect(by(part, "real_losses").volume).toBe(300_000);
    const none = computeLosses(base({ cases: [] }));
    expect(by(none, "unauthorised_consumption").volume).toBeNull();
    const off = computeLosses(base({ cases: null }));
    expect(by(off, "unauthorised_consumption")).toMatchObject({ status: "unavailable", source: "Billing is not licensed" });
  });

  it("does not subtract the context counts, and has no real loss when the balance is incomplete", () => {
    const f = computeLosses(base({ leakJobs: 4, inspectionFindings: 2 }));
    expect(by(f, "real_losses").volume).toBe(300_000);
    expect(by(f, "real_losses").detail).toMatchObject({ leakJobsPlacedOnDma: 4 });
    const inc = computeLosses(base({ nrwVolume: null, meterUnderRegistrationPercent: 2 }));
    expect(by(inc, "real_losses")).toMatchObject({ status: "unavailable", volume: null });
    expect(by(inc, "meter_inaccuracy").volume).toBe(10_000);
    expect(inc.negativeReal).toBe(false);
  });

  it("keeps a negative real loss as it is and flags it, but not when the NRW volume itself is negative", () => {
    const f = computeLosses(base({ nrwVolume: 5_000, meterUnderRegistrationPercent: 2 }));
    expect(by(f, "real_losses").volume).toBe(-5_000);
    expect(by(f, "real_losses").detail).toMatchObject({ negative: true });
    expect(f.negativeReal).toBe(true);
    const neg = computeLosses(base({ nrwVolume: -5_000, meterUnderRegistrationPercent: 2 }));
    expect(neg.negativeReal).toBe(false);
  });

  it("without Billing the percent components are unavailable", () => {
    const f = computeLosses(base({ billingLicensed: false, meterUnderRegistrationPercent: 2, dataHandlingErrorPercent: 1 }));
    expect(by(f, "meter_inaccuracy").volume).toBeNull();
    expect(by(f, "data_handling").volume).toBeNull();
  });

  it("rounds a percent half away from zero", () => {
    expect(percentOf(1, 50)).toBe(1); // 0.5 -> 1
    expect(percentOf(3, 50)).toBe(2); // 1.5 -> 2
    expect(percentOf(1000, 0)).toBe(0);
  });

  describe("properties", () => {
    const pct = fc.option(fc.integer({ min: 0, max: 10_000 }).map((x) => x / 100), { nil: null });
    const arb = fc.record({
      nrwVolume: fc.option(fc.integer({ min: -2_000_000, max: 5_000_000 }), { nil: null }),
      billedMeteredActual: fc.integer({ min: 0, max: 5_000_000 }),
      billedAuthorisedTotal: fc.integer({ min: 0, max: 5_000_000 }),
      billingLicensed: fc.boolean(),
      meterUnderRegistrationPercent: pct,
      dataHandlingErrorPercent: pct,
      cases: fc.option(fc.array(fc.record({ caseId: fc.uuid(), assessedUnits: fc.option(fc.integer({ min: 0, max: 100_000 }).map((x) => x / 1000), { nil: null }) }), { maxLength: 6 }), { nil: null }),
      inspectionFindings: fc.option(fc.nat(20), { nil: null }),
      leakJobs: fc.option(fc.nat(20), { nil: null }),
      meteredUnbilledAccounts: fc.nat(10),
    });

    it("available apparent components plus real losses add up to the NRW volume, and unavailable ones never count", () => {
      fc.assert(
        fc.property(arb, (input) => {
          const f = computeLosses(input);
          for (const c of f.components) expect((c.status === "unavailable") === (c.volume === null)).toBe(true);
          const sum = f.components.filter((c) => c.volume !== null).reduce((s, c) => s + c.volume!, 0);
          const real = f.components.find((c) => c.code === "real_losses")!;
          if (input.nrwVolume === null) expect(real.volume).toBeNull();
          else expect(sum).toBe(input.nrwVolume);
          // Only the remainder can be negative.
          for (const c of f.components.filter((x) => x.category === "apparent" && x.volume !== null)) expect(c.volume!).toBeGreaterThanOrEqual(0);
          expect(f.negativeReal).toBe(input.nrwVolume !== null && input.nrwVolume >= 0 && real.volume! < 0);
        }),
      );
    });
  });
});
