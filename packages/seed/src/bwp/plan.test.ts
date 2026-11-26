// Synthetic data only: no value here comes from the real balances file.
import { describe, expect, it } from "vitest";
import { fromMinor, parseBalances, repairNumber, repairNumbers, toMinor, type RepairedRow } from "./balances";
import { assignPhones, buildPlan, CUTOVER, findFamilies, importFiles, mapCategory, mapStatus, NO_BASELINE_COUNT, ROLLOVER_BASELINE, selectSample, totalsByRoute } from "./plan";

const report = (routes: { name: string; rows: string[][]; total: string }[]) =>
  [
    "Scheme:,TESTLAND,,,,,",
    "Zone:,,,,,,",
    ...routes.flatMap((r) => [`,${r.name},,,,,`, `Route,${r.name},,,,,`, ...r.rows.map((c) => c.join(",")), `,,RT Total:,${r.name.slice(0, 8)} ,,,${r.total}`, `,,Zone Total:,${r.name.slice(0, 8)} ,,,${r.total}`]),
    ",,Scheme Total:,,,,0.0",
    ",,,,,,01-01-26",
  ].join("\r\n");

const line = (account: string, name: string, balance: string, status = "ACTIVE", category = "domestic") => [account, "", name, category, status, "254000000001.00", balance];

describe("parseBalances", () => {
  it("reads rows per route, exactly, quoted names included", () => {
    const rows = parseBalances(
      report([
        { name: "ALPHA ROAD", rows: [line("1", "Test One", "100.10"), line("2", '"Test, Two"', "-0.35")], total: "99.75" },
        { name: "BETA", rows: [line("70003.0B", "Test  Three", "0.00", "SEALED", "Domestic")], total: "0.0" },
      ]),
    );
    expect(rows.map((r) => [r.route, r.rawAccount, r.name, r.balanceMinor])).toEqual([
      ["ALPHA ROAD", "1", "Test One", 10010n],
      ["ALPHA ROAD", "2", "Test, Two", -35n],
      ["BETA", "70003.0B", "Test Three", 0n],
    ]);
  });

  it("refuses a route that does not add up, a missing total and a bad amount", () => {
    expect(() => parseBalances(report([{ name: "ALPHA", rows: [line("1", "A", "10.00")], total: "11.0" }]))).toThrow(/adds up to 10.00/);
    expect(() => parseBalances(`Route,ALPHA\n${line("1", "A", "10.00").join(",")}`)).toThrow(/no "RT Total:"/);
    expect(() => parseBalances(report([{ name: "ALPHA", rows: [line("1", "Secret Name", "ten")], total: "1" }]))).toThrow(/^Balances file line 5: the balance is not an amount$/);
  });

  it("converts money without floats", () => {
    expect([toMinor("0.1"), toMinor("-12.05"), toMinor("7"), toMinor("1.234"), toMinor("")]).toEqual([10n, -1205n, 700n, null, null]);
    expect([fromMinor(-5n), fromMinor(123456n)]).toEqual(["-0.05", "1234.56"]);
  });
});

describe("account numbers", () => {
  it("repairs spreadsheet damage only", () => {
    expect(["70012.0B", "70012.00L", "70012.0m34", "70012.0000000", "70012", "70012c", "0.0111", "70012.5"].map(repairNumber)).toEqual(["70012B", "70012L", "70012M34", "70012", "70012", "70012C", "0.0111", "70012.5"]);
  });

  it("renumbers duplicates in file order and leaves out what it cannot read", () => {
    const rows = ["9.0000000", "9.0000000", "0.0111", "123456", "Some Person", "AB 1", "9.0K2"].map((rawAccount, i) => ({ line: i, route: "ALPHA", rawAccount, name: "x", category: "domestic", status: "ACTIVE", phone: "", balanceMinor: 0n }));
    const { rows: out, changes } = repairNumbers(rows);
    expect(out.map((r) => r.number)).toEqual(["9", "9-2", "9K2"]);
    expect(changes.map((c) => [c.raw, c.repaired, c.action])).toEqual([
      ["9.0000000", "9", "repaired"],
      ["9.0000000", "9-2", "duplicate_renumbered"],
      ["0.0111", "", "excluded"],
      ["123456", "", "excluded"],
      ["(text)", "", "excluded"],
      ["(text)", "", "excluded"],
      ["9.0K2", "9K2", "repaired"],
    ]);
  });
});

describe("status and category mapping", () => {
  it("follows the owner's mapping", () => {
    expect(mapStatus("ACTIVE")).toEqual({ commercial: "active", service: "connected" });
    expect(mapStatus("DISCONNECTED")).toEqual({ commercial: "active", service: "disconnected" });
    for (const word of ["DORMANT", "SEALED", "TERMINATED"]) expect(mapStatus(word)).toEqual({ commercial: "dormant", service: "disconnected" });
    expect(mapStatus("PENDING_PAYME")).toEqual({ commercial: "pending_payment", service: "disconnected" });
    expect(() => mapStatus("GONE")).toThrow(/Unknown account status/);
    expect(["domestic", "Domestic", "schools", "kiosks"].map(mapCategory)).toEqual(["domestic", "domestic", "institution", "kiosk"]);
    expect(() => mapCategory("farms")).toThrow(/Unknown category/);
  });
});

/** Three routes of 150 accounts, with every status, sign, a family each, and a route to leave out. */
function synthetic(): RepairedRow[] {
  const statuses = ["ACTIVE", "DORMANT", "SEALED", "TERMINATED", "PENDING_PAYME", "DISCONNECTED"];
  const rows: RepairedRow[] = [];
  const add = (route: string, number: string, name: string, i: number) =>
    rows.push({ line: rows.length + 1, route, rawAccount: number, number, name, category: i === 40 ? "schools" : "domestic", status: i > 0 && i <= 5 ? statuses[i]! : "ACTIVE", phone: `2547${String(rows.length).padStart(8, "0")}.00`, balanceMinor: i === 7 ? 0n : i === 8 ? -500n : BigInt(1000 + i) });
  ["ALPHA", "BETA", "GAMMA", "HOUSE INVESTMENT"].forEach((route, r) => {
    const base = (r + 1) * 1000;
    for (let i = 0; i < 150; i += 1) add(route, String(base + i), `Holder ${base + i}`, i);
    add(route, `${base + 20}B`, `${base + 20} Holder`, 20);
    add(route, `${base + 21}B`, "Somebody Else", 21);
  });
  return rows;
}

describe("selection", () => {
  const rows = synthetic();

  it("links only a suffixed number held in its parent's name on the same route", () => {
    expect([...findFamilies(rows)].filter(([c]) => c.startsWith("102"))).toEqual([["1020B", "1020"]]);
    const moved = rows.map((r) => (r.number === "1020B" ? { ...r, route: "BETA" } : r));
    expect(findFamilies(moved).has("1020B")).toBe(false);
  });

  it("takes the same accounts every time, with every status, sign and a family, and no excluded route", () => {
    const first = selectSample(rows, 100);
    expect(selectSample(rows, 100)).toEqual(first);
    expect(first.map((r) => r.route)).not.toContain("HOUSE INVESTMENT");
    for (const route of ["ALPHA", "BETA", "GAMMA"]) {
      const own = first.filter((r) => r.route === route);
      expect(own).toHaveLength(100);
      expect(new Set(own.map((r) => r.status)).size).toBe(6);
      expect(own.some((r) => r.balanceMinor === 0n)).toBe(true);
      expect(own.some((r) => r.balanceMinor < 0n)).toBe(true);
      const numbers = new Set(own.map((r) => r.number));
      expect([...findFamilies(rows)].some(([c, p]) => numbers.has(c) && numbers.has(p))).toBe(true);
    }
    expect(() => selectSample(rows, 200)).toThrow(/fewer than 200/);
  });

  it("makes up unique phones that avoid the file's own", () => {
    const numbers = ["1", "2", "3"];
    const phones = assignPhones(numbers);
    expect(assignPhones(numbers)).toEqual(phones);
    expect(new Set(phones.values()).size).toBe(3);
    for (const p of phones.values()) expect(p).toMatch(/^2547\d{8}$/);
    expect(assignPhones(numbers, new Set([phones.get("1")!])).get("1")).not.toBe(phones.get("1"));
  });

  it("plans meters, the rollover and missing baselines, and import files whose balances match the sample", () => {
    const plan = buildPlan(rows, 100);
    expect(buildPlan(rows, 100)).toEqual(plan);
    const real = new Set(rows.map((r) => r.phone.slice(0, 12)));
    expect([...plan.phones.values()].some((p) => real.has(p))).toBe(false);
    for (const a of plan.accounts) expect(a.meter === null).toBe(a.status.commercial === "pending_payment");
    const rollover = plan.accounts.find((a) => a.number === plan.rolloverAccount)!;
    expect(rollover.meter).toMatchObject({ dialDigits: 4, lastReading: ROLLOVER_BASELINE });
    expect(plan.accounts.filter((a) => a.meter && a.meter.lastReading === null).map((a) => a.number).sort()).toEqual([...plan.noBaselineAccounts].sort());
    expect(plan.noBaselineAccounts).toHaveLength(NO_BASELINE_COUNT);
    for (const a of plan.accounts) if (a.meter?.lastReading != null) expect(a.meter.lastReading).toBeLessThan(10 ** a.meter.dialDigits);
    for (const a of plan.accounts) expect(a.openedDate <= CUTOVER).toBe(true);

    const files = new Map(importFiles(plan, { domestic: "Domestic", institution: "Institution", kiosk: "Kiosk" }).map((f) => [f.name, f.text.trim().split("\n").slice(1)]));
    expect(files.get("accounts.csv")).toHaveLength(300);
    const parents = files.get("accounts.csv")!.map((l) => l.split(",")[4] !== "");
    expect(parents.indexOf(true)).toBeGreaterThan(0);
    expect(parents.slice(parents.indexOf(true)).every(Boolean)).toBe(true);
    const route = new Map(plan.accounts.map((a) => [a.number, a.route]));
    const written = files.get("opening_balances.csv")!.map((l) => l.split(","));
    expect(totalsByRoute(written.map((c) => ({ route: route.get(c[1]!)!, minor: toMinor(c[3]!)! })))).toEqual(totalsByRoute(selectSample(rows, 100).map((r) => ({ route: r.route, minor: r.balanceMinor }))));
  });
});
