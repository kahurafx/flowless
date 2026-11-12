import { ITEM_KINDS, ITEM_TRACKING, MATERIAL_CHARGE_REASONS, MATERIAL_CHARGE_STATUSES, MATERIAL_PRICING_BASES, MOVEMENT_KINDS, SERIAL_EVENT_KINDS, SERIAL_STATUSES } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import {
  CHARGE_REASON_LABELS,
  CHARGE_STATUS_LABELS,
  CHARGE_STATUS_TONES,
  ITEM_KIND_LABELS,
  MOVEMENT_KIND_LABELS,
  PRICING_BASIS_LABELS,
  SERIAL_EVENT_LABELS,
  SERIAL_STATUS_LABELS,
  SERIAL_STATUS_TONES,
  TRACKING_LABELS,
  bpToPercent,
  canReverse,
  canRetryCharge,
  emptyItemForm,
  holderKey,
  installedAt,
  itemChanges,
  itemFromForm,
  itemToForm,
  mayActOnHolder,
  nextMovementCursor,
  parseHolderKey,
  parseLevel,
  parseQuantity,
  parseSerialList,
  percentToBp,
  reversedIds,
  showQuantity,
} from "./inventory-view";

const ID = "3f2b8a5e-1c4d-4e6f-9a7b-0123456789ab";

describe("labels cover the shared vocabulary", () => {
  it("has a label for every value", () => {
    for (const k of ITEM_KINDS) expect(ITEM_KIND_LABELS[k]).toBeTruthy();
    for (const k of ITEM_TRACKING) expect(TRACKING_LABELS[k]).toBeTruthy();
    for (const k of MOVEMENT_KINDS) expect(MOVEMENT_KIND_LABELS[k]).toBeTruthy();
    for (const k of SERIAL_STATUSES) expect(SERIAL_STATUS_LABELS[k] && SERIAL_STATUS_TONES[k]).toBeTruthy();
    for (const k of SERIAL_EVENT_KINDS) expect(SERIAL_EVENT_LABELS[k]).toBeTruthy();
    for (const k of MATERIAL_CHARGE_STATUSES) expect(CHARGE_STATUS_LABELS[k] && CHARGE_STATUS_TONES[k]).toBeTruthy();
    for (const k of MATERIAL_CHARGE_REASONS) expect(CHARGE_REASON_LABELS[k]).toBeTruthy();
    for (const k of MATERIAL_PRICING_BASES) expect(PRICING_BASIS_LABELS[k]).toBeTruthy();
  });
});

describe("quantities stay decimal strings", () => {
  it("accepts up to three decimals and refuses zero, signs and exponents", () => {
    expect(parseQuantity("12.5")).toBe("12.5");
    expect(parseQuantity(" 1,250.125 ")).toBe("1250.125");
    expect(parseQuantity("0")).toBeNull();
    expect(parseQuantity("0.000")).toBeNull();
    expect(parseQuantity("1.2345")).toBeNull();
    expect(parseQuantity("-3")).toBeNull();
    expect(parseQuantity("1e3")).toBeNull();
    expect(parseQuantity("")).toBeNull();
  });
  it("allows an empty or zero reorder level", () => {
    expect(parseLevel("")).toEqual({ ok: true, value: null });
    expect(parseLevel("0")).toEqual({ ok: true, value: "0" });
    expect(parseLevel("x")).toEqual({ ok: false });
  });
  it("shows quantities without trailing zeros", () => {
    expect(showQuantity("12.500")).toBe("12.5");
    expect(showQuantity("3.000")).toBe("3");
    expect(showQuantity("100")).toBe("100");
    expect(showQuantity("100.010")).toBe("100.01");
  });
});

describe("markup is basis points by string arithmetic", () => {
  it("converts both ways without floats", () => {
    expect(percentToBp("12.5")).toBe(1250);
    expect(percentToBp("10")).toBe(1000);
    expect(percentToBp("0.07")).toBe(7);
    expect(percentToBp("1000")).toBe(100_000);
    expect(percentToBp("1000.01")).toBeNull();
    expect(percentToBp("1.234")).toBeNull();
    expect(percentToBp("abc")).toBeNull();
    expect(bpToPercent(1250)).toBe("12.5");
    expect(bpToPercent(1000)).toBe("10");
    expect(bpToPercent(7)).toBe("0.07");
    expect(bpToPercent(0)).toBe("0");
  });
  it("round-trips every two-decimal percentage", () => {
    for (let bp = 0; bp <= 2000; bp++) expect(percentToBp(bpToPercent(bp))).toBe(bp);
  });
});

describe("the item form", () => {
  const base = { ...emptyItemForm, code: "PIPE-20", name: "Pipe 20 mm", unit: "m" };

  it("builds a plain item", () => {
    const r = itemFromForm(base, "KES");
    expect(r.ok && r.value).toMatchObject({ code: "PIPE-20", kind: "consumable", tracking: "quantity", reorderLevel: null, billable: false, pricingBasis: null, salePrice: null, markupBp: null });
  });

  it("needs a charge item and a basis with what it needs when billable", () => {
    const noCode = itemFromForm({ ...base, billable: true, pricingBasis: "charge_item_price" }, "KES");
    expect(noCode.ok).toBe(false);
    const noPrice = itemFromForm({ ...base, billable: true, chargeItemCode: "MAT-PIPE", pricingBasis: "sale_price" }, "KES");
    expect(!noPrice.ok && noPrice.problems.join()).toContain("sale price");
    const noMarkup = itemFromForm({ ...base, billable: true, chargeItemCode: "MAT-PIPE", pricingBasis: "cost_plus" }, "KES");
    expect(!noMarkup.ok && noMarkup.problems.join()).toContain("markup");
    expect(itemFromForm({ ...base, billable: true, chargeItemCode: "MAT-PIPE", pricingBasis: "charge_item_price" }, "KES").ok).toBe(true);
  });

  it("keeps the sale price in minor units and the markup in basis points", () => {
    const r = itemFromForm({ ...base, billable: true, chargeItemCode: "MAT-PIPE", pricingBasis: "sale_price", salePrice: "1,250.50" }, "KES");
    expect(r.ok && r.value.salePrice).toBe(125_050n);
    const c = itemFromForm({ ...base, billable: true, chargeItemCode: "MAT-PIPE", pricingBasis: "cost_plus", markupPercent: "12.5" }, "KES");
    expect(c.ok && c.value.markupBp).toBe(1250);
  });

  it("drops pricing fields the basis does not use", () => {
    const r = itemFromForm({ ...base, billable: true, chargeItemCode: "X", pricingBasis: "charge_item_price", salePrice: "10", markupPercent: "5" }, "KES");
    expect(r.ok && [r.value.salePrice, r.value.markupBp]).toEqual([null, null]);
  });

  it("refuses a meter model that is not serial-tracked", () => {
    expect(itemFromForm({ ...base, meterModel: true }, "KES").ok).toBe(false);
    expect(itemFromForm({ ...base, meterModel: true, tracking: "serial" }, "KES").ok).toBe(true);
  });

  it("round-trips a stored item and reports only what changed", () => {
    const stored = { code: "M-15", name: "Meter 15 mm", kind: "fitting" as const, tracking: "serial" as const, unit: "each", meterModel: true, reorderLevel: "5.000", ownerUserId: ID, chargeItemCode: "MAT-M", billable: true, pricingBasis: "sale_price" as const, salePrice: 450_000n, markupBp: null };
    const form = itemToForm(stored, "KES");
    expect(form.reorderLevel).toBe("5");
    expect(form.salePrice).toBe("4500.00");
    const same = itemFromForm(form, "KES");
    expect(same.ok && itemChanges(stored, same.value)).toEqual({});
    const edited = itemFromForm({ ...form, name: "Meter 15 mm DN15", reorderLevel: "6" }, "KES");
    expect(edited.ok && itemChanges(stored, edited.value)).toEqual({ name: "Meter 15 mm DN15", reorderLevel: "6" });
    const cleared = itemFromForm({ ...form, ownerUserId: "" }, "KES");
    expect(cleared.ok && itemChanges(stored, cleared.value)).toEqual({ ownerUserId: null });
  });
});

describe("holders, serials and movements", () => {
  it("encodes a holder as one select value", () => {
    expect(parseHolderKey(holderKey({ kind: "crew", id: ID }))).toEqual({ kind: "crew", id: ID });
    expect(parseHolderKey("store:" + ID)).toBeNull();
    expect(parseHolderKey("user:nope")).toBeNull();
  });

  it("parses a serial list: upper-cased, de-duplicated, capped", () => {
    expect(parseSerialList("ab1\n AB1, cd2;;\n")).toEqual({ serials: ["AB1", "CD2"], duplicates: ["AB1"], tooMany: false });
    expect(parseSerialList(Array.from({ length: 201 }, (_, i) => `S${i}`).join("\n")).tooMany).toBe(true);
  });

  it("allows reversing a movement once, never a reversal", () => {
    expect(canReverse("receipt", false)).toBe(true);
    expect(canReverse("receipt", true)).toBe(false);
    expect(canReverse("reversal", false)).toBe(false);
    expect(reversedIds([{ kind: "reversal", reversesMovementId: "a" }, { kind: "receipt", reversesMovementId: null }])).toEqual(new Set(["a"]));
  });

  it("pages movements by the oldest seq shown", () => {
    expect(nextMovementCursor([{ seq: 9 }, { seq: 8 }], 2)).toBe(8);
    expect(nextMovementCursor([{ seq: 9 }], 2)).toBeNull();
  });

  it("lets a technician act only on their own custody", () => {
    expect(mayActOnHolder(false, { kind: "user", id: ID }, ID)).toBe(true);
    expect(mayActOnHolder(false, { kind: "crew", id: ID }, ID)).toBe(false);
    expect(mayActOnHolder(false, { kind: "user", id: "other" }, ID)).toBe(false);
    expect(mayActOnHolder(true, { kind: "crew", id: ID }, ID)).toBe(true);
  });

  it("finds the service point a meter is installed at", () => {
    expect(installedAt([{ kind: "register", reference: null }, { kind: "install", reference: "sp1" }])).toBe("sp1");
    expect(installedAt([{ kind: "install", reference: "sp1" }, { kind: "remove", reference: "sp1" }])).toBeNull();
  });

  it("offers retry for failed and skipped charges only", () => {
    expect(canRetryCharge("failed", "charge_failed")).toBe(true);
    expect(canRetryCharge("skipped", "charging_off")).toBe(true);
    expect(canRetryCharge("skipped", "reversed_before_charge")).toBe(false);
    expect(canRetryCharge("charged", null)).toBe(false);
  });
});
