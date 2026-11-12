import { describe, expect, it } from "vitest";
import { oneOffAmount, quantityMilli, roundHalfUp } from "./one-off-pricing";

describe("one-off pricing (I-05)", () => {
  it("parses quantities with at most three places", () => {
    expect(quantityMilli("2.5")).toBe(2500n);
    expect(quantityMilli("0.001")).toBe(1n);
    expect(quantityMilli("0")).toBeNull();
    expect(quantityMilli("1.2345")).toBeNull();
    expect(quantityMilli("-1")).toBeNull();
    expect(quantityMilli("abc")).toBeNull();
  });

  it("rounds half up once per line", () => {
    expect(roundHalfUp(5n, 10n)).toBe(1n);
    expect(roundHalfUp(4n, 10n)).toBe(0n);
    // 0.333 x 10.00 = 3.33 exactly; 0.5 x 0.03 = 0.015 rounds to 0.02
    expect(oneOffAmount("0.333", { kind: "unit_price", unitPrice: 1000n }, null)).toBe(333n);
    expect(oneOffAmount("0.500", { kind: "unit_price", unitPrice: 3n }, null)).toBe(2n);
    expect(oneOffAmount("0.499", { kind: "unit_price", unitPrice: 3n }, null)).toBe(1n);
  });

  it("uses the charge item's amount in force, or a caller's total, and refuses what it cannot price", () => {
    expect(oneOffAmount("3", { kind: "charge_item_price" }, 25_000n)).toBe(75_000n);
    expect(oneOffAmount("3", { kind: "charge_item_price" }, null)).toBeNull();
    expect(oneOffAmount("3", { kind: "total", amount: 123n }, null)).toBe(123n);
    expect(oneOffAmount("0", { kind: "unit_price", unitPrice: 5n }, null)).toBeNull();
  });
});
