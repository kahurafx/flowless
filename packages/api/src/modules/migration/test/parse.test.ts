import ExcelJS from "exceljs";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { candidateStems, parseCsvText, parseUpload } from "../parse";
import { applyMapping, autoMapping, csvField, safeCell, templateCsv } from "../templates";
import { inferEntity } from "../stage";

async function workbook(sheets: Record<string, unknown[][]>): Promise<Uint8Array> {
  const book = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(sheets)) book.addWorksheet(name).addRows(rows);
  return new Uint8Array(await book.xlsx.writeBuffer());
}

describe("CSV parsing (Q-01)", () => {
  it("reads quotes, embedded line breaks, a BOM, CRLF and skips blank lines", () => {
    const t = parseCsvText('﻿legacy_id,name,note\r\nC1,"Smith, J","said ""hi"""\r\n\r\nC2,Wanjiru,"two\nlines"\r\nC3,,\r\n');
    expect(t.headers).toEqual(["legacy_id", "name", "note"]);
    expect(t.rows.map((r) => r.cells)).toEqual([
      ["C1", "Smith, J", 'said "hi"'],
      ["C2", "Wanjiru", "two\nlines"],
      ["C3", "", ""],
    ]);
    // Source rows count the physical line, header being 1 (the quoted line break is line 4).
    expect(t.rows.map((r) => r.sourceRow)).toEqual([2, 4, 6]);
  });

  it("detects a semicolon or tab delimiter and pads short rows", () => {
    expect(parseCsvText("a;b;c\n1;2;3\n4;5\n").rows.map((r) => r.cells)).toEqual([["1", "2", "3"], ["4", "5", ""]]);
    expect(parseCsvText("a\tb\n1\t2\n").rows[0]!.cells).toEqual(["1", "2"]);
  });

  it("returns an empty table for an empty file", () => {
    expect(parseCsvText("")).toEqual({ sourceName: "", headers: [], rows: [] });
  });
});

describe("Excel and zip parsing (Q-01)", () => {
  it("reads every sheet with a header: text, numbers, dates and formulas become text", async () => {
    const bytes = await workbook({
      customers: [["legacy_id", "name", "joined", "balance"], ["C1", "Wanjiru", new Date("2020-03-05T00:00:00Z"), 1250.5], ["", "", "", ""], ["C2", "Baraka", "", 0]],
      empty: [],
    });
    const tables = await parseUpload("legacy.xlsx", bytes);
    expect(tables.map((t) => t.sourceName)).toEqual(["customers"]);
    expect(tables[0]!.headers).toEqual(["legacy_id", "name", "joined", "balance"]);
    expect(tables[0]!.rows.map((r) => r.cells)).toEqual([["C1", "Wanjiru", "2020-03-05", "1250.5"], ["C2", "Baraka", "", "0"]]);
    expect(tables[0]!.rows.map((r) => r.sourceRow)).toEqual([2, 4]);
  });

  it("reads a zip of CSV and Excel files, ignoring other files and hidden folders", async () => {
    const xlsx = await workbook({ accounts: [["legacy_id"], ["A1"]] });
    const zip = zipSync({
      "customers.csv": strToU8("legacy_id,name\nC1,Wanjiru\n"),
      "data/meters.csv": strToU8("legacy_id\nM1\nM2\n"),
      "extra.xlsx": xlsx,
      "readme.txt.bak": strToU8("ignore me"),
      "__MACOSX/customers.csv": strToU8("junk"),
    });
    const tables = await parseUpload("export.zip", zip);
    expect(tables.map((t) => [t.sourceName, t.rows.length])).toEqual([["customers.csv", 1], ["data/meters.csv", 2], ["extra.xlsx#accounts", 1]]);
  });

  it("refuses a zip that unpacks too large and a file of another type", async () => {
    const files = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`f${i}.csv`, strToU8("a\n1\n")]));
    await expect(parseUpload("many.zip", zipSync(files))).rejects.toThrow(/more than 100 files/);
    await expect(parseUpload("notes.pdf", new Uint8Array())).rejects.toThrow(/not a CSV/);
  });
});

describe("entity names, templates and mapping (Q-01, Q-03)", () => {
  it("guesses the entity from the sheet, member or file name and drops a part number", () => {
    expect(inferEntity("customers_002.csv", "")).toBe("customers");
    expect(inferEntity("legacy.xlsx", "Service Points")).toBe("service_points");
    expect(inferEntity("export.zip", "data/Opening-Balances.csv")).toBe("opening_balances");
    expect(inferEntity("whatever.csv", "")).toBeNull();
    expect(inferEntity("whatever.csv", "", "meters")).toBe("meters");
    expect(candidateStems("a_part3.csv", "")).toEqual(["a"]);
  });

  const loader = { columns: [{ key: "name", label: "Full name", required: true }, { key: "phone", label: "Phone", required: false }] };

  it("makes a template from the loader's columns, legacy_id first, and guesses the mapping", () => {
    expect(templateCsv(loader)).toBe("﻿legacy_id,name,phone\r\n");
    const mapping = autoMapping(loader, ["Legacy ID", "FULL NAME", "Town"]);
    expect(mapping).toEqual({ legacy_id: "Legacy ID", name: "FULL NAME" });
    expect(applyMapping(loader, mapping, { "Legacy ID": " C1 ", "FULL NAME": "Wanjiru", Town: "x" })).toEqual({ legacy_id: "C1", name: "Wanjiru", phone: "" });
  });

  it("quotes CSV fields and defuses formulas", () => {
    expect(csvField('a,"b"')).toBe('"a,""b"""');
    expect(safeCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(safeCell("fine")).toBe("fine");
  });
});
