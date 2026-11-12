import { describe, expect, it } from "vitest";
import { INVENTORY_KEYS, POLICY_KEYS, POLICY_KEY_LIST, POLICY_SPECS, summarizePolicy, valueFromForm, valueToForm } from "./policy-settings";

// The defaults the API registers (packages/api/src/modules/inventory settings files).
const DEFAULTS: Record<string, unknown> = {
  [POLICY_KEYS.inventoryValuation]: { method: "weighted_average" },
  [POLICY_KEYS.inventoryConsistency]: { enabled: true, disconnectionRemovesMeter: false, connectedWithoutMeter: "after_removal", ownerUserId: null, disconnectionStoreId: null },
  [POLICY_KEYS.inventoryMaterialCharging]: { enabled: false, invoiceTypeCode: "materials", ownerUserId: null },
};
const ID = "3f2b8a5e-1c4d-4e6f-9a7b-0123456789ab";

describe("Inventory settings forms (I-01, I-03, I-05)", () => {
  it("are editable through the settings action's allow-list", () => {
    for (const key of INVENTORY_KEYS) expect(POLICY_KEY_LIST).toContain(key);
  });

  it("round-trip every default unchanged", () => {
    for (const key of INVENTORY_KEYS) {
      const spec = POLICY_SPECS[key]!;
      expect(valueFromForm(spec, valueToForm(spec, DEFAULTS[key], "KES"), "KES", DEFAULTS[key])).toEqual({ ok: true, value: DEFAULTS[key] });
    }
  });

  it("stores a chosen owner and store, and clears them again", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.inventoryConsistency]!;
    const form = { ...valueToForm(spec, DEFAULTS[POLICY_KEYS.inventoryConsistency], "KES"), ownerUserId: ID, disconnectionStoreId: ID, disconnectionRemovesMeter: "true" };
    const set = valueFromForm(spec, form, "KES", DEFAULTS[POLICY_KEYS.inventoryConsistency]);
    expect(set).toEqual({ ok: true, value: { enabled: true, disconnectionRemovesMeter: true, connectedWithoutMeter: "after_removal", ownerUserId: ID, disconnectionStoreId: ID } });
    const cleared = valueFromForm(spec, { ...form, ownerUserId: "", disconnectionStoreId: "" }, "KES", set.ok ? set.value : {});
    expect(cleared).toMatchObject({ ok: true, value: { ownerUserId: null, disconnectionStoreId: null } });
  });

  it("refuses an owner that is not an id, and an unknown mode", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.inventoryConsistency]!;
    const base = valueToForm(spec, DEFAULTS[POLICY_KEYS.inventoryConsistency], "KES");
    expect(valueFromForm(spec, { ...base, ownerUserId: "someone" }, "KES").ok).toBe(false);
    expect(valueFromForm(spec, { ...base, connectedWithoutMeter: "sometimes" }, "KES").ok).toBe(false);
  });

  it("turns material charging on and keeps the invoice type", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.inventoryMaterialCharging]!;
    const form = { ...valueToForm(spec, DEFAULTS[POLICY_KEYS.inventoryMaterialCharging], "KES"), enabled: "true" };
    expect(valueFromForm(spec, form, "KES")).toEqual({ ok: true, value: { enabled: true, invoiceTypeCode: "materials", ownerUserId: null } });
    expect(valueFromForm(spec, { ...form, invoiceTypeCode: "" }, "KES").ok).toBe(false);
  });

  it("summarises without printing an id", () => {
    expect(summarizePolicy(POLICY_KEYS.inventoryMaterialCharging, { enabled: false, invoiceTypeCode: "materials", ownerUserId: ID })).not.toContain(ID);
  });
});
