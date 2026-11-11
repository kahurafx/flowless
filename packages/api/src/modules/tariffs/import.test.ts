import { describe, expect, it } from "vitest";
import { parseBands, parseFlatAmounts } from "./import";
import { parseImportDate, parseMinorUnits } from "../../kernel/import-values";

describe("import cell parsers (Q-01, money is exact)", () => {
  it("parses bands of any number, in any spacing, and money exactly", () => {
    const many = Array.from({ length: 9 }, (_, i) => `${i * 10}-${(i + 1) * 10}=${100 + i}.05`).join(";");
    const parsed = parseBands(`${many};90-=200`);
    expect("bands" in parsed && parsed.bands.length).toBe(10);
    expect("bands" in parsed && parsed.bands[0]).toEqual({ from: 0, to: 10, rate: "10005" });
    expect("bands" in parsed && parsed.bands.at(-1)).toEqual({ from: 90, to: null, rate: "20000" });
    expect(parseBands("0-6=1,050.50; 6-=2")).toEqual({ bands: [{ from: 0, to: 6, rate: "105050" }, { from: 6, to: null, rate: "200" }] });
    expect(parseFlatAmounts("15mm=1500; 20mm=2,500.50")).toEqual({ amounts: [{ key: "15mm", amount: "150000" }, { key: "20mm", amount: "250050" }] });
    expect(parseFlatAmounts("3500")).toEqual({ amounts: [{ key: null, amount: "350000" }] });
    expect("problems" in parseFlatAmounts("a=x")).toBe(true);
  });

  it("reads money as exact minor units and dates in two layouts", () => {
    expect(parseMinorUnits("1,250.50")).toBe(125050n);
    expect(parseMinorUnits("82.5")).toBe(8250n);
    expect(parseMinorUnits("300")).toBe(30000n);
    expect(parseMinorUnits("0.07")).toBe(7n);
    expect(parseMinorUnits("10.505")).toBeNull();
    expect(parseMinorUnits("1e3")).toBeNull();
    expect(parseMinorUnits("12,34.00")).toBeNull();
    expect(parseMinorUnits("-5.00")).toBe(-500n);
    expect(parseMinorUnits("9007199254740993.99")).toBe(900719925474099399n);
    expect(parseImportDate("2024-03-31")).toBe("2024-03-31");
    expect(parseImportDate("31/03/2024")).toBe("2024-03-31");
    expect(parseImportDate("1.7.2023")).toBe("2023-07-01");
    expect(parseImportDate("2024-02-30")).toBeNull();
    expect(parseImportDate("03/31/2024")).toBeNull();
  });
});
