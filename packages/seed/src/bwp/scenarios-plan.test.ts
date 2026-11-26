// Synthetic data only: no value here comes from the real balances file.
import { describe, expect, it } from "vitest";
import { buildHistoryPlan, profileOf, unitsUsed } from "./history-plan";
import type { Plan, PlannedAccount } from "./plan";
import { billOf, CAMPAIGN_ROUTE,COLLECTOR_ROUTE, pickScenarios, pickedNumbers, scenarioId } from "./scenarios-plan";

const ROUTES = ["ALPHA", "BRAVO", "CHARLIE", "DELTA"];

function account(i: number, over: Partial<PlannedAccount> = {}): PlannedAccount {
  const number = String(80_000 + i);
  return {
    number,
    route: ROUTES[i % ROUTES.length]!,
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
    ...over,
  };
}

const accounts = [
  ...Array.from({ length: 1200 }, (_, i) => account(i + 1)),
  ...Array.from({ length: 5 }, (_, i) => account(2000 + i, { status: { commercial: "active", service: "disconnected" } })),
  ...Array.from({ length: 5 }, (_, i) => account(3000 + i, { status: { commercial: "pending_payment", service: "disconnected" }, meter: null })),
];
const plan: Plan = {
  routes: ROUTES.map((name, i) => ({ name, zoneCode: `Z-0${i + 1}`, routeCode: `R-0${i + 1}`, dmaCode: i === 0 ? "DMA-01" : null })),
  accounts,
  phones: new Map(),
  rolloverAccount: "80001",
  noBaselineAccounts: ["80002", "80003"],
};
const history = buildHistoryPlan(plan);
const picks = pickScenarios(plan, history);

describe("BWP UAT scenario picks", () => {
  it("is stable", () => {
    expect(pickScenarios(plan, history)).toEqual(picks);
    expect(pickScenarios({ ...plan, accounts: [...plan.accounts].reverse() }, history)).toEqual(picks);
  });

  it("uses each account once and none of the accounts other steps reserve", () => {
    const numbers = pickedNumbers(picks);
    expect(new Set(numbers).size).toBe(numbers.length);
    const reserved = new Set([plan.rolloverAccount, ...plan.noBaselineAccounts, ...Object.values(history.scenarios).flat()]);
    expect(numbers.filter((n) => reserved.has(n))).toEqual([]);
  });

  it("takes collections accounts from those that stop paying, the collector's own on its route", () => {
    for (const number of Object.values(picks.collections)) expect(["never", "lapsed"]).toContain(profileOf(number));
    const route = new Map(accounts.map((a) => [a.number, a.route]));
    const collectorRoute = plan.routes.find((r) => r.routeCode === COLLECTOR_ROUTE)!.name;
    const { commitmentGood, commitmentDefaulted, dispute, testerDispute } = picks.collections;
    for (const number of [commitmentGood, commitmentDefaulted, dispute, testerDispute]) expect(route.get(number)).toBe(collectorRoute);
  });

  it("puts the contact gaps on the campaign route", () => {
    const route = new Map(accounts.map((a) => [a.number, a.route]));
    const name = plan.routes.find((r) => r.routeCode === CAMPAIGN_ROUTE)!.name;
    for (const number of [...picks.dataQuality.noPhone, ...picks.dataQuality.placeholderPhone]) expect(route.get(number)).toBe(name);
  });

  it("fails loudly when the data cannot serve a scenario", () => {
    const few = { ...plan, accounts: accounts.slice(0, 20) };
    expect(() => pickScenarios(few, buildHistoryPlan(few))).toThrow(/BWP UAT data/);
  });

  it("finds a bill of a given use on the first tariff", () => {
    const found = billOf(history, 6)!;
    expect(unitsUsed(history.read.get(found.number)!, found.month)).toBe(6);
    expect(found.month).not.toBe("2026-10");
    expect(billOf(history, 999)).toBeNull();
  });

  it("derives stable ids", () => {
    expect(scenarioId("a")).toBe(scenarioId("a"));
    expect(scenarioId("a")).not.toBe(scenarioId("b"));
    expect(scenarioId("a")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
