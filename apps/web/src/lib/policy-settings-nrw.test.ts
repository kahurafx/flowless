import { describe, expect, it } from "vitest";
import { assumedFromForm, lossAssumptionStates, assumedToForm, NRW_KEYS, POLICY_KEYS, POLICY_KEY_LIST, POLICY_SPECS, summarizePolicy, valueFromForm, valueToForm } from "./policy-settings";

// The defaults the API registers (packages/api/src/modules/nrw/settings.ts).
const DEFAULTS: Record<string, unknown> = {
  [POLICY_KEYS.nrwCoverage]: { minimumShare: 0.8, assumptionHeavyShare: 0.5 },
  [POLICY_KEYS.nrwLoss]: { meterUnderRegistrationPercent: null, dataHandlingErrorPercent: null },
  [POLICY_KEYS.nrwWindows]: { defaultDays: null },
  [POLICY_KEYS.nrwSchedule]: { mode: "monthly", dayOfMonth: 2, ownerUserId: null },
};

describe("NRW settings forms (R-01, R-02)", () => {
  it("are editable through the settings action's allow-list", () => {
    for (const key of NRW_KEYS) expect(POLICY_KEY_LIST).toContain(key);
  });

  it("round-trip the field-based defaults unchanged", () => {
    for (const key of Object.keys(DEFAULTS)) {
      const spec = POLICY_SPECS[key]!;
      expect(valueFromForm(spec, valueToForm(spec, DEFAULTS[key], "KES"), "KES", DEFAULTS[key])).toEqual({ ok: true, value: DEFAULTS[key] });
    }
  });

  it("refuses a coverage share above one", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.nrwCoverage]!;
    expect(valueFromForm(spec, { minimumShare: "1.5" }, "KES", DEFAULTS[POLICY_KEYS.nrwCoverage]).ok).toBe(false);
  });

  it("round-trips assumed consumption rows and refuses bad ones", () => {
    const stored = { unitsPerMonth: { DOM: 10, KIOSK: 4.5 } };
    expect(assumedToForm(stored)).toEqual([{ code: "DOM", units: "10" }, { code: "KIOSK", units: "4.5" }]);
    expect(assumedFromForm(assumedToForm(stored))).toEqual({ ok: true, value: stored });
    expect(assumedFromForm([])).toEqual({ ok: true, value: { unitsPerMonth: {} } });
    expect(assumedFromForm([{ code: "", units: "3" }]).ok).toBe(false);
    expect(assumedFromForm([{ code: "A", units: "-1" }]).ok).toBe(false);
    expect(assumedFromForm([{ code: "A", units: "1" }, { code: "A", units: "2" }]).ok).toBe(false);
    expect(summarizePolicy(POLICY_KEYS.nrwAssumed, stored)).toBe("2 categories assumed");
    expect(summarizePolicy(POLICY_KEYS.nrwAssumed, { unitsPerMonth: {} })).toBe("Nothing assumed");
  });

  it("keeps not set (empty) apart from an explicit zero in the loss assumptions form", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.nrwLoss]!;
    const base = DEFAULTS[POLICY_KEYS.nrwLoss];
    expect(valueFromForm(spec, { meterUnderRegistrationPercent: "", dataHandlingErrorPercent: "" }, "KES", base)).toEqual({ ok: true, value: { meterUnderRegistrationPercent: null, dataHandlingErrorPercent: null } });
    expect(valueFromForm(spec, { meterUnderRegistrationPercent: "0", dataHandlingErrorPercent: "1.5" }, "KES", base)).toEqual({ ok: true, value: { meterUnderRegistrationPercent: 0, dataHandlingErrorPercent: 1.5 } });
    expect(valueFromForm(spec, { meterUnderRegistrationPercent: "101", dataHandlingErrorPercent: "" }, "KES", base).ok).toBe(false);
    expect(valueToForm(spec, { meterUnderRegistrationPercent: null, dataHandlingErrorPercent: 0 }, "KES")).toMatchObject({ meterUnderRegistrationPercent: "", dataHandlingErrorPercent: "0" });
  });

  it("says in words what is not set", () => {
    expect(lossAssumptionStates({ meterUnderRegistrationPercent: null, dataHandlingErrorPercent: null })).toEqual([
      { label: "Meter under-registration", set: false, text: "Not set: shown as unavailable on the water balance" },
      { label: "Data-handling error", set: false, text: "Not set: shown as unavailable on the water balance" },
    ]);
    expect(lossAssumptionStates({ meterUnderRegistrationPercent: 0, dataHandlingErrorPercent: 2.5 })).toEqual([
      { label: "Meter under-registration", set: true, text: "0 percent: an explicit zero" },
      { label: "Data-handling error", set: true, text: "2.5 percent" },
    ]);
    expect(summarizePolicy(POLICY_KEYS.nrwLoss, { meterUnderRegistrationPercent: null, dataHandlingErrorPercent: 0 })).toBe("meter under-registration: not set; data-handling error: 0 percent");
  });
});
