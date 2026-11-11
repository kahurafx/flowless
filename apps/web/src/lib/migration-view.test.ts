import { IMPORT_BATCH_STATUSES, IMPORT_ENTITIES } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import {
  BATCH_STATUS_LABELS,
  BATCH_STATUS_TONES,
  cleanMapping,
  commitProgress,
  csvRecords,
  formatBp,
  guessEntity,
  mimeOf,
  nextStep,
  parseSignedAmount,
  parseTolerance,
  partName,
  periodOf,
  signedAmountText,
  splitCsv,
} from "./migration-view";

describe("migration labels", () => {
  it("cover every batch status", () => {
    for (const s of IMPORT_BATCH_STATUSES) {
      expect(BATCH_STATUS_LABELS[s]).toBeTruthy();
      expect(BATCH_STATUS_TONES[s]).toBeTruthy();
    }
  });
});

describe("file handling", () => {
  it("accepts csv, xlsx and zip only", () => {
    expect(mimeOf("a.CSV")).toBe("text/csv");
    expect(mimeOf("a.xlsx")).toContain("spreadsheetml");
    expect(mimeOf("a.zip")).toBe("application/zip");
    expect(mimeOf("a.pdf")).toBeNull();
  });

  it("guesses the entity from the file name, parts included", () => {
    expect(guessEntity("customers.csv")).toBe("customers");
    expect(guessEntity("customers_002.csv")).toBe("customers");
    expect(guessEntity("Opening Balances.csv")).toBe("opening_balances");
    expect(guessEntity("export-2024.csv")).toBeNull();
    for (const e of IMPORT_ENTITIES) expect(guessEntity(`${e.key}.csv`)).toBe(e.key);
  });

  it("names parts the way staging reads them", () => {
    expect(partName("customers.csv", 1)).toBe("customers_001.csv");
    expect(partName("customers_001.csv", 12)).toBe("customers_012.csv");
  });

  it("splits records outside quotes only", () => {
    expect(csvRecords('a,b\r\n"x\ny",2\n3,4')).toEqual(["a,b", '"x\ny",2', "3,4"]);
  });

  it("splits a large csv into parts that repeat the header and never cut a quoted line break", () => {
    const rows = Array.from({ length: 50 }, (_, i) => `${i},"line one\nline two ${i}"`);
    const text = `id,note\r\n${rows.join("\r\n")}\r\n`;
    const parts = splitCsv(text, 300);
    expect(parts.length).toBeGreaterThan(3);
    const back: string[] = [];
    for (const part of parts) {
      const records = csvRecords(part);
      expect(records[0]).toBe("id,note");
      back.push(...records.slice(1));
    }
    expect(back).toEqual(rows);
  });

  it("keeps the byte order mark on every part and a header-only file as one part", () => {
    const parts = splitCsv("﻿id\r\n1\r\n2\r\n3\r\n", 5);
    expect(parts.every((p) => p.startsWith("﻿id\r\n"))).toBe(true);
    expect(splitCsv("id\r\n", 100)).toEqual(["id\r\n"]);
    expect(splitCsv("", 100)).toEqual([]);
  });
});

describe("progress and next step", () => {
  it("counts committed, skipped and failed rows against the rows that can commit", () => {
    const counts = [
      { total: 10, errors: 2, committed: 4, skipped: 1, failed: 0 },
      { total: 2, errors: 0, committed: 0, skipped: 0, failed: 1 },
    ];
    expect(commitProgress(counts)).toEqual({ done: 6, total: 10, percent: 60 });
    expect(commitProgress([])).toEqual({ done: 0, total: 0, percent: 0 });
  });

  it("says the next step by state and permission", () => {
    expect(nextStep("uploading", { run: true, rollback: false }, 0)).toContain("Add the files");
    expect(nextStep("dry_run_ready", { run: true, rollback: false }, 3)).toContain("3 rows have errors");
    expect(nextStep("committed", { run: true, rollback: true }, 0)).toContain("rollback");
    expect(nextStep("committed", { run: true, rollback: false }, 0)).toBe("Committed.");
  });
});

describe("money in the forms", () => {
  it("reads signed amounts exactly, never as floats", () => {
    expect(parseSignedAmount("-50.00", "KES")).toBe(-5000n);
    expect(parseSignedAmount("1,250.5", "KES")).toBe(125050n);
    expect(parseSignedAmount("0", "KES")).toBe(0n);
    expect(parseSignedAmount("1.234", "KES")).toBeNull();
    expect(parseSignedAmount("abc", "KES")).toBeNull();
  });

  it("writes minor units back as the input text", () => {
    expect(signedAmountText(-5000n, "KES")).toBe("-50.00");
    expect(signedAmountText(5n, "KES")).toBe("0.05");
    expect(parseSignedAmount(signedAmountText(-123456789n, "KES"), "KES")).toBe(-123456789n);
  });

  it("formats basis points as a percentage", () => {
    expect(formatBp(50)).toBe("0.50 %");
    expect(formatBp(-1234)).toBe("-12.34 %");
    expect(formatBp(null)).toBe("");
  });
});

describe("small mappers", () => {
  it("takes a month or nothing", () => {
    expect(periodOf("2024-07")).toBe("2024-07");
    expect(periodOf("2024-13")).toBeUndefined();
    expect(periodOf(undefined)).toBeUndefined();
  });

  it("leaves unmapped columns out of a mapping", () => {
    expect(cleanMapping({ a: "A", b: "" })).toEqual({ a: "A" });
  });

  it("checks the tolerance form", () => {
    expect(parseTolerance({ toleranceMinor: "100", toleranceBp: "50", roundingMinor: "100" })).toEqual({ toleranceMinor: "100", toleranceBp: 50, roundingMinor: "100" });
    expect(typeof parseTolerance({ toleranceMinor: "1.5", toleranceBp: "50", roundingMinor: "100" })).toBe("string");
    expect(typeof parseTolerance({ toleranceMinor: "1", toleranceBp: "10001", roundingMinor: "100" })).toBe("string");
  });
});
