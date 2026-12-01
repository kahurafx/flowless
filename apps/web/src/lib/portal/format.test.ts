import { describe, expect, it } from "vitest";
import { cleanPhone, day, maskPhone, moment, money, parseMajorAmount, phoneLooksUsable } from "./format";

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

// NF-33, U-04: a moment is shown on the organization's clock, wherever the server is.
describe("moment", () => {
  const at = "2026-11-30T20:30:00Z";
  it("uses the organization's zone", () => {
    expect(moment(at, "en", "Africa/Nairobi")).toMatch(/30 Nov 2026.*23:30/);
    expect(moment(new Date(at), "en", "Pacific/Auckland")).toMatch(/1 Dec 2026.*09:30/);
    expect(moment(at, "en", "America/Lima")).toMatch(/30 Nov 2026.*15:30/);
  });
  it("falls back to Nairobi without one", () => {
    expect(moment(at, "en", null)).toBe(moment(at, "en", "Africa/Nairobi"));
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
