// Synthetic data only: no value here comes from the real balances file.
import { describe, expect, it } from "vitest";
import { buildHistoryPlan } from "./history-plan";
import { bulkSeries, DMA_SETUPS, dmaUse, inflow, NRW_WINDOWS, STANDPIPE } from "./nrw-plan";
import type { Plan, PlannedAccount } from "./plan";

const routes: Plan["routes"] = ["ALPHA", "BRAVO", "CHARLIE"].map((name, i) => ({ name, zoneCode: `Z-0${i + 1}`, routeCode: `R-0${i + 1}`, dmaCode: `DMA-0${i + 1}` }));
const accounts: PlannedAccount[] = Array.from({ length: 300 }, (_, i) => {
  const number = String(70_000 + i);
  return {
    number,
    route: routes[i % 3]!.name,
    parent: null,
    customer: number,
    name: "Test",
    category: "domestic",
    legacyStatus: "ACTIVE",
    status: { commercial: "active", service: "connected" },
    openedDate: "2020-01-01",
    openingMinor: 0n,
    latitude: "0",
    longitude: "0",
    meter: { serial: `T-${number}`, dialDigits: 5, lastReading: 500 + i },
  };
});
const plan: Plan = { routes, accounts, phones: new Map(), rolloverAccount: "70000", noBaselineAccounts: ["70001"] };
const history = buildHistoryPlan(plan);

describe("BWP water balance plan", () => {
  it("covers the three DMAs and leaves each in the state UAT asks for", () => {
    expect(DMA_SETUPS.map((d) => [d.code, d.balances.at(-1)!.month, d.balances.at(-1)!.expected])).toEqual([
      ["DMA-01", "2026-10", "ok"],
      ["DMA-02", "2026-11", "low_coverage"],
      ["DMA-03", "2026-10", "incomplete"],
    ]);
    for (const dma of DMA_SETUPS) {
      for (const { month, expected } of dma.balances) expect(dma.readMonths.includes(month)).toBe(expected !== "incomplete");
    }
  });

  it("puts through each inlet what the zone used and assumed, plus the loss", () => {
    for (const dma of DMA_SETUPS) {
      const series = bulkSeries(plan, history, dma);
      expect(series.readings.map((r) => r.date)).toEqual(["2026-07-31", ...dma.readMonths.map((m) => NRW_WINDOWS[m].to)]);
      expect(series.initial).toBeLessThan(series.readings[0]!.value);
      for (const [i, month] of dma.readMonths.entries()) {
        const volume = series.readings[i + 1]!.value - series.readings[i]!.value;
        expect(volume).toBe(inflow(plan, history, dma, month));
        if (month === "2026-11") continue;
        const used = dmaUse(plan, history, dma.code, month) + dma.standpipes * STANDPIPE.unitsPerMonth;
        expect(used).toBeGreaterThan(0);
        expect((volume - used) / volume).toBeCloseTo(dma.loss, 2);
      }
    }
  });

  it("reads November at October's rate for the days read, and nothing in the future", () => {
    const dma = DMA_SETUPS[1]!;
    expect(inflow(plan, history, dma, "2026-11") / inflow(plan, history, dma, "2026-10")).toBeCloseTo(17 / 30, 2);
    expect(NRW_WINDOWS["2026-11"].to < "2026-11-18").toBe(true);
  });

  it("fails when a DMA has no route", () => {
    expect(() => dmaUse({ routes: [], accounts }, history, "DMA-01", "2026-08")).toThrow(/BWP NRW/);
  });
});
