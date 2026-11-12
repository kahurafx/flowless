import { describe, expect, it } from "vitest";
import { oneOffAmount } from "../billing";
import { materialPricing } from "./charging-pricing";

const base = { salePrice: null, markupBp: null, lineValue: 30_000n };

describe("material pricing (I-05)", () => {
  it("sale price is a unit price, charge item price defers to Billing", () => {
    expect(materialPricing({ ...base, basis: "sale_price", salePrice: 1_200n })).toEqual({ kind: "unit_price", unitPrice: 1_200n });
    expect(materialPricing({ ...base, basis: "charge_item_price" })).toEqual({ kind: "charge_item_price" });
  });

  it("cost plus is the line cost with the markup, rounded half up once", () => {
    expect(materialPricing({ ...base, basis: "cost_plus", markupBp: 2_500 })).toEqual({ kind: "total", amount: 37_500n });
    // 1 x 1.005 = 1.005 -> 1.01 (half up)
    expect(materialPricing({ ...base, lineValue: 1n, basis: "cost_plus", markupBp: 5_000 })).toEqual({ kind: "total", amount: 2n });
    expect(materialPricing({ ...base, lineValue: 3n, basis: "cost_plus", markupBp: 1_667 })).toEqual({ kind: "total", amount: 4n });
    expect(materialPricing({ ...base, lineValue: 0n, basis: "cost_plus", markupBp: 1_000 })).toEqual({ kind: "total", amount: 0n });
  });

  it("gives no price when the item's setup is incomplete", () => {
    expect(materialPricing({ ...base, basis: null })).toBeNull();
    expect(materialPricing({ ...base, basis: "sale_price" })).toBeNull();
    expect(materialPricing({ ...base, basis: "cost_plus" })).toBeNull();
  });

  it("zero markup keeps the cost; a unit price times a quantity agrees with Billing's line", () => {
    expect(materialPricing({ ...base, basis: "cost_plus", markupBp: 0 })).toEqual({ kind: "total", amount: 30_000n });
    const p = materialPricing({ ...base, basis: "sale_price", salePrice: 30_050n })!;
    expect(oneOffAmount("2.5", p, null)).toBe(75_125n);
  });
});
