import { describe, expect, it } from "vitest";
import { cleanPhone, day, maskPhone, money, parseMajorAmount, phoneLooksUsable } from "./format";

describe("money", () => {
  it("formats minor units without floats", () => {
    expect(money(123_456_789_012_345_678n, "KES", "en")).toContain("1,234,567,890,123,456.78");
    expect(money(-5000n, "KES", "en")).toContain("50.00");
  });
  it("parses major units to minor units", () => {
    expect(parseMajorAmount("1,250.50", "KES")).toBe(125_050n);
    expect(parseMajorAmount("500", "KES")).toBe(50_000n);
    expect(parseMajorAmount("0", "KES")).toBeNull();
    expect(parseMajorAmount("12.345", "KES")).toBeNull();
    expect(parseMajorAmount("abc", "KES")).toBeNull();
  });
});

describe("day", () => {
  it("does not shift a calendar day across zones", () => {
    expect(day("2026-03-01", "en")).toContain("1");
    expect(day("2026-03-01", "en")).toContain("2026");
    expect(day(null, "en")).toBe("");
  });
});

describe("phones", () => {
  it("cleans typed numbers", () => {
    expect(cleanPhone(" 0712 345-678 ")).toBe("0712345678");
    expect(cleanPhone("+254 712 345 678")).toBe("+254712345678");
  });
  it("judges usability loosely", () => {
    expect(phoneLooksUsable("0712345678")).toBe(true);
    expect(phoneLooksUsable("071")).toBe(false);
  });
  it("masks the middle", () => {
    expect(maskPhone("+254712345678")).toBe("+25•••••••678");
    expect(maskPhone("123")).toBe("123");
  });
});
