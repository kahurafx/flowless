import { describe, expect, it } from "vitest";
import { parseDelimited, parseStatement, parseStatementAmount, parseStatementDate, statementFormatSchema } from "./statement-format";

const format = (over: Record<string, unknown> = {}) => statementFormatSchema.parse({ dateFormat: "DD/MM/YYYY", ...over });
const NAIROBI = "Africa/Nairobi";

describe("parseDelimited", () => {
  it("handles quotes, embedded delimiters and line breaks, BOM, CRLF and blank lines", () => {
    const rows = parseDelimited('﻿a,b,c\r\n"x, y","say ""hi""","two\nlines"\r\n\r\nlast,,\r\n', ",");
    expect(rows.map((r) => r.fields)).toEqual([
      ["a", "b", "c"],
      ["x, y", 'say "hi"', "two\nlines"],
      ["last", "", ""],
    ]);
    expect(rows.map((r) => r.line)).toEqual([1, 2, 5]);
  });

  it("refuses a file that ends inside a quote", () => {
    expect(() => parseDelimited('a,"b', ",")).toThrow(/quoted/);
  });

  it("reads other delimiters", () => {
    expect(parseDelimited("a;b\n1;2", ";").map((r) => r.fields)).toEqual([["a", "b"], ["1", "2"]]);
    expect(parseDelimited("a\tb", "\t")[0]!.fields).toEqual(["a", "b"]);
  });
});

describe("dates and amounts", () => {
  it("reads each format in the organization's time zone, with an optional time", () => {
    expect(parseStatementDate("01/03/2025", "DD/MM/YYYY", NAIROBI)?.toISOString()).toBe("2025-02-28T21:00:00.000Z");
    expect(parseStatementDate("03/01/2025 14:30", "MM/DD/YYYY", NAIROBI)?.toISOString()).toBe("2025-03-01T11:30:00.000Z");
    expect(parseStatementDate("2025-03-01", "YYYY-MM-DD", "UTC")?.toISOString()).toBe("2025-03-01T00:00:00.000Z");
    expect(parseStatementDate("2025/03/01", "YYYY/MM/DD", "UTC")).not.toBeNull();
    expect(parseStatementDate("1-Mar-2025", "DD-MMM-YYYY", "UTC")?.toISOString()).toBe("2025-03-01T00:00:00.000Z");
    expect(parseStatementDate("01-03-2025", "DD-MM-YYYY", "UTC")).not.toBeNull();
  });

  it("refuses dates that are not real or not in the format", () => {
    for (const bad of ["31/02/2025", "32/01/2025", "2025-03-01", "01/13/2025", "", "01/03/1980", "01/03/2025 25:00"]) expect(parseStatementDate(bad, "DD/MM/YYYY", "UTC")).toBeNull();
  });

  it("reads amounts exactly, without floats", () => {
    expect(parseStatementAmount("1,234.50")).toBe(123_450n);
    expect(parseStatementAmount("KES 10")).toBe(1_000n);
    expect(parseStatementAmount("0.1")).toBe(10n);
    expect(parseStatementAmount("9007199254740993.01")).toBe(900_719_925_474_099_301n);
    expect(parseStatementAmount("-5")).toBeNull();
    expect(parseStatementAmount("12.345")).toBeNull();
    expect(parseStatementAmount("abc")).toBeNull();
  });
});

describe("parseStatement", () => {
  it("maps columns by header (any case) or position and reports each bad line", () => {
    const csv = "DATE,reference,Amount,Account\n01/03/2025,R1,10.00,A-1\n01/03/2025,,10.00,A-2\n01/03/2025,R3,x,A-3\n01/03/2025,R1,5.00,A-4";
    const { rows, fileErrors } = parseStatement(csv, format(), NAIROBI);
    expect(fileErrors).toEqual([]);
    expect(rows.map((r) => r.errors)).toEqual([[], ["The reference is empty"], ['"x" is not an amount'], ["The reference R1 is repeated (first on line 2)"]]);
    expect(rows[0]).toMatchObject({ rowNumber: 2, reference: "R1", amount: 1_000n, accountReference: "A-1", currency: "KES" });

    const byPosition = parseStatement("R1,01/03/2025,5.00\n", format({ hasHeader: false, columns: { reference: 1, date: 2, amount: 3 } }), NAIROBI);
    expect(byPosition.rows[0]).toMatchObject({ reference: "R1", amount: 500n });
  });

  it("skips non-credits, takes the account from the narrative, and skips title lines", () => {
    const csv = "Bank statement\nRef,Date,Credit,Narrative\nR1,01/03/2025,100.00,Paid acc 1001 water\nR2,01/03/2025,,Charge\nR3,01/03/2025,0.00,Zero";
    const { rows } = parseStatement(csv, format({ skipLines: 1, columns: { reference: "Ref", credit: "Credit", date: "Date", narrative: "Narrative" }, accountPattern: "acc\\s+(\\d+)" }), NAIROBI);
    expect(rows.map((r) => [r.reference, r.skipReason, r.accountReference])).toEqual([
      ["R1", null, "1001"],
      ["R2", "Not a credit", null],
      ["R3", "Not a credit", null],
    ]);
  });

  it("reports a mapping that does not fit the file instead of reading rows", () => {
    expect(parseStatement("A,B\n1,2", format(), NAIROBI)).toMatchObject({ rows: [], fileErrors: expect.arrayContaining([expect.stringContaining('"Reference"')]) });
    expect(parseStatement("A\n1", format({ accountPattern: "(" , columns: { reference: 1, amount: 1, date: 1 } }), NAIROBI).fileErrors).toEqual(["The account pattern is not a valid regular expression"]);
  });

  it("needs exactly one of amount and credit", () => {
    expect(statementFormatSchema.safeParse({ columns: { amount: "A", credit: "B" } }).success).toBe(false);
    expect(statementFormatSchema.safeParse({ columns: {} }).success).toBe(false);
  });
});
