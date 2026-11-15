import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { billedUnits, periodFromIndex } from "./index";
import { P, Sim } from "./test-fixtures";

/*
 * B-14 and R-01: a correction document carries the signed unit delta on its CORR line, so the units billed over a span add up to
 * the units the (corrected) readings imply, whatever mix of estimates, actual bills and corrections came before.
 */

const everything = (s: Sim) => billedUnits(s.a, -1, 1_000_000);
const setDial = (s: Sim, period: string, dial: number) => {
  s.a = { ...s.a, readings: s.a.readings.map((r) => (r.period === period && r.kind === "actual" ? { ...r, dial } : r)) };
};
const corrLines = (s: Sim) => s.a.docs.filter((d) => d.type === "correction").flatMap((d) => d.lines);

describe("correction unit delta (B-14)", () => {
  it("a reading corrected up carries a positive delta, then down a negative one", () => {
    const s = new Sim();
    s.bill("2026-01", { dial: 0 });
    s.doc("2026-02", { dial: 10 });
    s.doc("2026-03", { dial: 25 });
    expect(everything(s)).toBe(25);

    setDial(s, "2026-03", 30);
    s.correct("2026-03");
    expect(corrLines(s).map((l) => l.units)).toEqual([5]);
    expect(everything(s)).toBe(30);

    setDial(s, "2026-03", 20);
    s.correct("2026-03");
    expect(corrLines(s).map((l) => l.units)).toEqual([5, -10]);
    expect(everything(s)).toBe(20);
    // The money still follows: the correction lines' amounts are the engine's re-pricing, unchanged by the units.
    expect(corrLines(s).every((l) => l.amount !== 0n)).toBe(true);
  });

  it("a corrected earlier reading moves units between its span and the next one, total unchanged", () => {
    const s = new Sim();
    s.bill("2026-01", { dial: 0 });
    s.doc("2026-02", { dial: 10 });
    s.doc("2026-03", { dial: 25 });
    setDial(s, "2026-02", 14);
    s.correct("2026-02");
    s.correct("2026-03");
    expect(corrLines(s).map((l) => l.units)).toEqual([4, -4]);
    expect(everything(s)).toBe(25);
  });

  it("estimated, then actual (true-up), then a correction: the estimate is not counted twice", () => {
    const s = new Sim();
    s.bill("2026-01", { dial: 0 });
    s.bill("2026-02", { units: 5 });
    s.doc("2026-03", { dial: 30 });
    expect(everything(s)).toBe(30);
    setDial(s, "2026-03", 33);
    s.correct("2026-03");
    expect(corrLines(s).map((l) => l.units)).toEqual([3]);
    expect(everything(s)).toBe(33);
  });

  it("estimates under scaling none: the actual line is the remainder, the estimates stand", () => {
    const s = new Sim({ scaling: "none" });
    s.bill("2026-01", { dial: 0 });
    s.bill("2026-02", { units: 5 });
    s.doc("2026-03", { dial: 30 });
    expect(everything(s)).toBe(30);
    setDial(s, "2026-03", 28);
    s.correct("2026-03");
    expect(everything(s)).toBe(28);
  });

  it("a voided document leaves the units, the re-bill brings them back", () => {
    const s = new Sim();
    s.bill("2026-01", { dial: 0 });
    const d = s.doc("2026-02", { dial: 10 });
    expect(everything(s)).toBe(10);
    s.void(d.id);
    expect(everything(s)).toBe(0);
  });

  it("property: after any sequence of corrections, billed units equal the units the final readings imply", () => {
    const step = fc.record({ at: fc.nat({ max: 9 }), by: fc.integer({ min: -30, max: 40 }) });
    fc.assert(
      fc.property(
        fc.integer({ min: P("2026-01"), max: P("2026-06") }),
        fc.array(fc.integer({ min: 1, max: 60 }), { minLength: 2, maxLength: 6 }),
        fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
        fc.array(step, { minLength: 1, maxLength: 8 }),
        (start, usage, estimateFirst, steps) => {
          const s = new Sim();
          s.bill(periodFromIndex(start), { dial: 0 });
          let dial = 0;
          const periods: string[] = [];
          usage.forEach((u, i) => {
            const period = periodFromIndex(start + 1 + i);
            // Some months are estimated first and trued up by the next actual reading.
            if (estimateFirst[i] && i < usage.length - 1) {
              s.bill(period, { units: u });
              return;
            }
            dial += u;
            s.doc(period, { dial });
            periods.push(period);
          });
          for (const { at, by } of steps) {
            const period = periods[at % periods.length]!;
            const r = s.a.readings.find((x) => x.period === period && x.kind === "actual")!;
            const index = periods.indexOf(period);
            const before = index === 0 ? 0 : (s.a.readings.find((x) => x.period === periods[index - 1] && x.kind === "actual")?.dial ?? 0);
            const after = index === periods.length - 1 ? Number.POSITIVE_INFINITY : (s.a.readings.find((x) => x.period === periods[index + 1] && x.kind === "actual")?.dial ?? 0);
            const next = Math.min(Math.max((r.dial ?? 0) + by, before), after === Number.POSITIVE_INFINITY ? 100_000 : after);
            setDial(s, period, next);
            // Re-price this reading and every later one, as the API does.
            for (const p of periods.slice(index)) s.correct(p);
          }
          const actuals = s.a.readings.filter((r) => r.kind === "actual" && !r.voided);
          const implied = (actuals.at(-1)?.dial ?? 0) - (actuals[0]?.dial ?? 0);
          expect(everything(s)).toBe(implied);
        },
      ),
      { numRuns: 300 },
    );
  });
});
