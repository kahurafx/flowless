import { spanCharge, type TariffVersion } from "@flowless/billing-engine";
import { describe, expect, it } from "vitest";
import { compareAmount, compareBilling, compareClosing, formatBp, percentBp, unitsToMicro, type Tolerance } from "../parallel-run-math";
import { judge, priceUnits, spanOf, UNCONFIRMED_ABOVE_UNITS_PER_MONTH, type ReplayLine } from "../replay";

const tol: Tolerance = { toleranceMinor: 100n, toleranceBp: 50, roundingMinor: 100n };
const legacy = (billed: bigint | null, units: string | null = null, invoiceCount: number | null = null) => ({ billed, units, invoiceCount });
const flowless = (billed: bigint, units: string | null = null, estimated = false) => ({ billed, units, invoiceCount: 1, estimated });

describe("parallel-run math (Q-10)", () => {
  it("amounts: matched, within tolerance (absolute or percent), different; the difference is Flowless less legacy", () => {
    expect(compareAmount(1000n, 1000n, tol)).toEqual({ status: "matched", difference: 0n, bp: 0 });
    expect(compareAmount(1000n, 900n, tol)).toMatchObject({ status: "within_tolerance", difference: -100n });
    expect(compareAmount(1000n, 1101n, tol)).toMatchObject({ status: "different", difference: 101n, bp: 1010 });
    // 0.5 % of 1,000,000 is 5,000: beyond 100 minor units but within the percentage.
    expect(compareAmount(1_000_000n, 1_004_000n, tol)).toMatchObject({ status: "within_tolerance", bp: 40 });
    expect(compareAmount(1_000_000n, 1_006_000n, tol).status).toBe("different");
    // Legacy zero: the ratio is undefined, only the absolute tolerance can save it.
    expect(compareAmount(0n, 50n, tol)).toMatchObject({ status: "within_tolerance", bp: null });
    expect(compareAmount(0n, 5000n, tol)).toMatchObject({ status: "different", bp: null });
    expect(compareAmount(1000n, 1000n, { ...tol, toleranceMinor: 0n })).toMatchObject({ status: "matched" });
    expect(compareAmount(1000n, 1001n, { ...tol, toleranceMinor: 0n, toleranceBp: 0 }).status).toBe("different");
  });

  it("percentages are integer basis points, rounded half up, never floats", () => {
    expect(percentBp(1n, 3n)).toBe(3333);
    expect(percentBp(-1n, 8n)).toBe(1250);
    expect(percentBp(5n, 0n)).toBeNull();
    expect(formatBp(5)).toBe("0.05");
    expect(formatBp(1010)).toBe("10.10");
    expect(formatBp(null)).toBe("");
  });

  it("units are compared exactly as decimals", () => {
    expect(unitsToMicro("42")).toBe(42_000_000n);
    expect(unitsToMicro("42.000000")).toBe(42_000_000n);
    expect(unitsToMicro("0.5")).toBe(500_000n);
    expect(unitsToMicro("")).toBeNull();
    expect(unitsToMicro("abc")).toBeNull();
  });

  it("billing: missing in either system, with the cause where it can be told", () => {
    const base = { noBaselineHeld: false, imported: true, tolerance: tol };
    expect(compareBilling({ ...base, legacy: legacy(130_050n, "42", 1), flowless: null })).toMatchObject({ status: "missing_flowless", difference: null, reason: "not_billed" });
    expect(compareBilling({ ...base, noBaselineHeld: true, legacy: legacy(130_050n, "42", 1), flowless: null })).toMatchObject({ status: "missing_flowless", reason: "no_baseline" });
    expect(compareBilling({ ...base, imported: false, legacy: legacy(130_050n, "42", 1), flowless: null })).toMatchObject({ status: "missing_flowless", reason: "account_not_imported" });
    expect(compareBilling({ ...base, legacy: null, flowless: flowless(5000n, "10") })).toMatchObject({ status: "missing_legacy", difference: null });
    expect(compareBilling({ ...base, legacy: null, flowless: flowless(5000n, "10", true) })).toMatchObject({ status: "missing_legacy", reason: "estimated" });
    // Legacy billed nothing and Flowless billed nothing: nothing to compare, not a difference.
    expect(compareBilling({ ...base, legacy: legacy(0n, null, 0), flowless: null })).toMatchObject({ status: "matched" });
  });

  it("billing: classifies a difference as estimated, units, rounding or tariff", () => {
    const base = { noBaselineHeld: false, imported: true, tolerance: tol };
    expect(compareBilling({ ...base, legacy: legacy(100_000n, "40"), flowless: flowless(90_000n, "40", true) })).toMatchObject({ status: "different", reason: "estimated" });
    expect(compareBilling({ ...base, legacy: legacy(100_000n, "40"), flowless: flowless(90_000n, "36") })).toMatchObject({ status: "different", reason: "units_differ", unitsDifference: -4_000_000n });
    expect(compareBilling({ ...base, legacy: legacy(100_000n, "40"), flowless: flowless(100_070n, "40.000000") })).toMatchObject({ status: "within_tolerance", reason: "rounding" });
    expect(compareBilling({ ...base, legacy: legacy(100_000n, "40"), flowless: flowless(110_000n, "40") })).toMatchObject({ status: "different", reason: "tariff_difference", difference: 10_000n, bp: 1000 });
    expect(compareBilling({ ...base, legacy: legacy(100_000n, null), flowless: flowless(110_000n, "40") })).toMatchObject({ status: "different", reason: "units_unknown" });
    expect(compareBilling({ ...base, legacy: legacy(100_000n, "40"), flowless: flowless(100_000n, "40") })).toMatchObject({ status: "matched", reason: null });
  });

  it("closing balances compare the same way and name which side is missing", () => {
    expect(compareClosing(5000n, 5000n, tol).status).toBe("matched");
    expect(compareClosing(5000n, 4000n, tol)).toMatchObject({ status: "different", difference: -1000n });
    expect(compareClosing(5000n, null, tol).status).toBe("missing_flowless");
    expect(compareClosing(null, 5000n, tol).status).toBe("missing_legacy");
  });
});

describe("replay verification, the pure part (NF-61)", () => {
  /** The reference tariff of billing-engine.html (minor units per unit). */
  const reference: TariffVersion = {
    id: "ref",
    from: "2020-01",
    standing: 0n,
    bands: [
      { upTo: 6, rate: 8250n },
      { upTo: 20, rate: 9600n },
      { upTo: 50, rate: 11000n },
      { upTo: 100, rate: 13100n },
      { upTo: 300, rate: 17250n },
      { upTo: null, rate: 24000n },
    ],
  };
  const line = (legacyAmount: bigint, recomputedAmount: bigint | null, basis: ReplayLine["basis"] = "recomputed", unconfirmedBands = false): ReplayLine => ({ position: 0, lineType: "consumption", description: "x", legacyAmount, recomputedAmount, basis, note: null, unconfirmedBands });

  const BASE = 2024 * 12 + 4;
  // A small deterministic generator keeps the property test repeatable.
  const rng = (seed: number) => () => ((seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296) / 4_294_967_296);

  it("an invoice priced by the engine itself is reproduced; one cent more or less is a difference (property)", () => {
    const next = rng(8);
    for (let i = 0; i < 300; i++) {
      const units = Math.floor(next() * 700);
      const months = 1 + Math.floor(next() * 3);
      const span = { from: BASE, to: BASE + months };
      const priced = priceUnits(units, span, [reference], "by_period")!;
      expect(priced.amount).toBe(spanCharge(units, span.from, span.to, [reference], "by_period")!.amount);
      const standing = BigInt(Math.floor(next() * 50_000));
      const lines = [line(priced.amount, priced.amount, "recomputed", units > UNCONFIRMED_ABOVE_UNITS_PER_MONTH * months), { ...line(standing, null, "carried"), lineType: "standing" }];
      const total = priced.amount + standing;
      expect(judge(total, lines)).toMatchObject({ status: "reproduced", difference: 0n, recomputedTotal: total });
      const off = judge(total + 1n, lines);
      expect(off).toMatchObject({ status: "differs", difference: -1n });
      expect(judge(total - 1n, lines)).toMatchObject({ status: "differs", difference: 1n });
    }
  });

  it("a difference is never hidden by a line that could not be priced again", () => {
    expect(judge(1000n, [line(600n, 700n), line(400n, null, "not_replayable")])).toMatchObject({ status: "differs", difference: 100n });
    expect(judge(1000n, [line(600n, 600n), line(400n, null, "not_replayable")])).toMatchObject({ status: "not_replayable", difference: 0n });
  });

  it("the reference tariff's top band is the OQ-1 placeholder: units beyond 300 a month are flagged, not assumed right", () => {
    const flagged = judge(0n, [line(0n, 0n, "recomputed", true)]);
    expect(flagged.unconfirmedBands).toBe(true);
    // The legacy 689-unit bill in the requirements cost 139,642; the placeholder band gives a different figure, which the report must show.
    const priced = priceUnits(689, { from: BASE, to: BASE + 1 }, [reference], "by_period")!;
    expect(priced.amount).not.toBe(13_964_200n);
  });

  it("an invoice's months come from its period, else its issue month", () => {
    expect(spanOf({ issuedOn: "2024-02-29", periodFrom: "2024-02-01", periodTo: "2024-02-29" })).toEqual({ from: 2024 * 12 + 1 - 1, to: 2024 * 12 + 1 });
    expect(spanOf({ issuedOn: "2024-04-05", periodFrom: null, periodTo: null })).toEqual({ from: 2024 * 12 + 3 - 1, to: 2024 * 12 + 3 });
    const quarter = spanOf({ issuedOn: "2024-03-31", periodFrom: "2024-01-01", periodTo: "2024-03-31" });
    expect(quarter.to - quarter.from).toBe(3);
  });
});
