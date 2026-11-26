// Synthetic data only.
import { describe, expect, it } from "vitest";
import { comparisonFile, legacyFiles } from "./migration-files";

const accounts = [
  { suffix: "1", opening: "1000.00", closing: "1000.00" },
  { suffix: "2", opening: "800.00", closing: "850.00" },
];

describe("BWP migration demo files", () => {
  const files = legacyFiles("DEMO", accounts);
  const rows = (name: string) => files.find((f) => f.name === `${name}.csv`)!.text.trim().split("\n").slice(1);

  it("prefixes every legacy id, so nothing collides with another import", () => {
    for (const file of files) for (const row of file.text.trim().split("\n").slice(1)) expect(row.startsWith("DEMO-")).toBe(true);
  });

  it("has one row per account in each account file and keeps the legacy closing figure", () => {
    for (const name of ["customers", "accounts", "service_points", "meters", "last_readings", "opening_balances"]) expect(rows(name)).toHaveLength(2);
    expect(rows("opening_balances")[1]).toBe("DEMO-OB-2,DEMO-A-2,2026-07-31,800.00,850.00");
  });

  it("writes one comparison row per account and month", () => {
    const file = comparisonFile("CMP", [{ account: "81000", period: "2026-10", units: 5, billed: "562.50", closing: "10.00", invoices: 1, payments: 0, readings: 1 }]);
    expect(file.text).toContain("CMP-81000-2026-10,81000,2026-10,5,562.50,10.00,1,0,1");
  });
});
