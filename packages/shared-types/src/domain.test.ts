import { describe, expect, it } from "vitest";
import { normalizePhone } from "./accounts";
import { isEmailIdentifier, normalizeOrganizationCode, qualifiedUsername } from "./sign-in";
import { exceptionAge } from "./exceptions";
import { money } from "./money";
import { entitlementProblem } from "./modules";
import { buildStatement, type StatementLine } from "./statement";

const line = (id: string, day: number, amountMinor: bigint, type: StatementLine["type"] = "invoice"): StatementLine => ({
  id,
  postedAt: new Date(Date.UTC(2026, 9, day)),
  type,
  reference: id,
  description: id,
  amount: money(amountMinor, "KES"),
});

// B-17, I-2: the running balance is derived from the lines, in posting order.
describe("buildStatement", () => {
  it("derives the running balance in posting order", () => {
    const rows = buildStatement("KES", 0n, [line("pay", 5, -64500n, "payment"), line("inv", 1, 64500n)]);
    expect(rows.map((r) => [r.id, r.runningBalance.amountMinor])).toEqual([
      ["inv", 64500n],
      ["pay", 0n],
    ]);
  });

  it("starts from the opening balance", () => {
    const [row] = buildStatement("KES", 10000n, [line("inv", 1, 34000n)]);
    expect(row?.runningBalance.amountMinor).toBe(44000n);
  });

  it("rejects a line in another currency", () => {
    expect(() => buildStatement("KES", 0n, [{ ...line("x", 1, 1n), amount: money(1n, "USD") }])).toThrow(/USD/);
  });
});

// NF-24, NF-33: ages are the organization's calendar days, not elapsed 24-hour periods.
describe("exceptionAge", () => {
  it.each([
    // 23:30 on 30 November in Nairobi, read at 00:30 on 1 December.
    ["2026-11-30T20:30:00Z", "2026-11-30T21:30:00Z", 1, "fresh"],
    // 00:30 to 23:00 on 1 December: 22.5 hours, the same day.
    ["2026-11-30T21:30:00Z", "2026-12-01T20:00:00Z", 0, "fresh"],
    // 25 hours across two midnights.
    ["2026-11-30T20:30:00Z", "2026-12-01T21:30:00Z", 2, "ageing"],
    ["2026-11-01T20:30:00Z", "2026-11-07T21:30:00Z", 7, "overdue"],
  ] as const)("raised %s, at %s is %i days, %s", (raised, now, days, bucket) => {
    expect(exceptionAge(new Date(raised), new Date(now), "Africa/Nairobi")).toEqual({ days, bucket });
  });

  it("counts on the zone it is given", () => {
    expect(exceptionAge(new Date("2026-11-30T20:30:00Z"), new Date("2026-11-30T21:30:00Z"), "UTC").days).toBe(0);
  });
});

// C-01: placeholder phones count as no phone.
describe("normalizePhone", () => {
  it.each([
    ["25400000000", null],
    ["+254000000000", null],
    ["", null],
    [null, null],
    ["0712 345 678", "0712345678"],
    ["+254712345678", "+254712345678"],
  ])("%s → %s", (raw, expected) => {
    expect(normalizePhone(raw)).toBe(expected);
  });
});

describe("sign-in identifiers", () => {
  it("normalizes organization codes and rejects anything that is not one", () => {
    expect(normalizeOrganizationCode("  MajiSafi ")).toBe("majisafi");
    expect(normalizeOrganizationCode("maji-safi")).toBeNull();
    expect(normalizeOrganizationCode("")).toBeNull();
  });

  it("qualifies local usernames with the organization code", () => {
    expect(qualifiedUsername("kilima", " Baraka ")).toBe("kilima.baraka");
    expect(isEmailIdentifier("wanjiru@majisafi.test")).toBe(true);
    expect(isEmailIdentifier("baraka")).toBe(false);
  });
});

// K-04: module licensing.
describe("entitlements", () => {
  it("accepts modules whose dependencies are licensed", () => {
    expect(entitlementProblem([])).toBeNull();
    expect(entitlementProblem(["gis", "work-orders"])).toBeNull();
    expect(entitlementProblem(["accounts", "tariffs", "billing"])).toBeNull();
  });

  it("names what a module is missing", () => {
    expect(entitlementProblem(["billing", "accounts"])).toBe("billing needs tariffs");
    expect(entitlementProblem(["nrw"])).toBe("nrw needs metering");
  });
});

describe("module matrix (NF-31)", () => {
  it("lists only licensable combinations, each module absent and present at least once", async () => {
    const { MODULE_KEYS, entitlementProblem, moduleMatrix, dependentsOf } = await import("./modules");
    const matrix = moduleMatrix();
    for (const c of matrix) expect({ name: c.name, problem: entitlementProblem(c.modules) }).toEqual({ name: c.name, problem: null });
    for (const m of MODULE_KEYS) {
      expect(matrix.some((c) => c.modules.includes(m))).toBe(true);
      expect(matrix.some((c) => !c.modules.includes(m) && c.modules.length > 0)).toBe(true);
    }
    expect(dependentsOf("accounts")).toEqual(["tariffs", "metering", "billing", "payments", "collections", "nrw", "portal"]);
    expect(matrix.find((c) => c.name === "only nrw")!.modules).toEqual(["accounts", "metering", "nrw"]);
  });
});
