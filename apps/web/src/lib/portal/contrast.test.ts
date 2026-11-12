import { describe, expect, it } from "vitest";
import { NEUTRAL_BRAND, contrastRatio, parseHex, portalColors } from "./contrast";

describe("contrastRatio", () => {
  it("matches the WCAG reference values", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
    expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 1);
  });
  it("is symmetric and rejects non-colours", () => {
    expect(contrastRatio("#123456", "#fedcba")).toBe(contrastRatio("#fedcba", "#123456"));
    expect(contrastRatio("red", "#ffffff")).toBeNull();
    expect(parseHex("#12345")).toBeNull();
  });
});

describe("portalColors", () => {
  it("keeps a dark brand with white text", () => {
    expect(portalColors("#0B5394", null)).toMatchObject({ brand: "#0b5394", brandText: "#ffffff", custom: true });
  });
  it("picks black text on a light brand", () => {
    expect(portalColors("#fde68a", null)).toMatchObject({ brand: "#fde68a", brandText: "#000000", custom: true });
  });
  it("never returns a pair below 4.5:1", () => {
    for (const hex of ["#777777", "#808080", "#ff0000", "#00aa00", "#3366cc", "#ff8800", "#123456", "#abcdef"]) {
      const c = portalColors(hex, null);
      expect(contrastRatio(c.brand, c.brandText)).toBeGreaterThanOrEqual(4.5);
    }
  });
  it("falls back to the neutral colours for a missing or malformed colour", () => {
    expect(portalColors(null, null)).toMatchObject({ brand: NEUTRAL_BRAND, custom: false, accent: null });
    expect(portalColors("blue", "nope")).toMatchObject({ brand: NEUTRAL_BRAND, custom: false, accent: null });
  });
  it("drops an accent that is invisible on the light or the dark page", () => {
    expect(portalColors(null, "#ffff00").accent).toBeNull();
    expect(portalColors(null, "#101010").accent).toBeNull();
    expect(portalColors(null, "#e11d48").accent).toBe("#e11d48");
  });
});
