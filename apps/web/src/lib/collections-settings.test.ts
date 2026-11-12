import { describe, expect, it } from "vitest";
import {
  COLLECTIONS_KEYS,
  commitmentsFromForm,
  commitmentsToForm,
  emptyKind,
  emptyStage,
  rulesFromForm,
  rulesToForm,
  stageOrderWarnings,
  summarizeCollections,
} from "./collections-settings";
import { POLICY_KEYS, POLICY_KEY_LIST, POLICY_SPECS, valueFromForm, valueToForm } from "./policy-settings";

// The API's defaults (modules/collections rules.ts, standing.ts, service-requests.ts), copied here so a drift fails the test.
const DEFAULT_RULES = {
  enabled: false,
  stages: [
    { key: "reminder", name: "Reminder", action: "reminder", minDaysOverdue: 7, minBalance: "1", categoryIds: [], repeatAfterDays: 14 },
    { key: "final_notice", name: "Final notice", action: "final_notice", minDaysOverdue: 21, minBalance: "1", categoryIds: [], repeatAfterDays: 14 },
    { key: "collector_visit", name: "Collector visit", action: "collector_task", minDaysOverdue: 30, minBalance: "1", categoryIds: [], repeatAfterDays: 14 },
    { key: "disconnection", name: "Disconnection list", action: "disconnection_list", minDaysOverdue: 45, minBalance: "1", categoryIds: [], repeatAfterDays: 14 },
  ],
};
const DEFAULT_COMMITMENTS = {
  graceDays: 2,
  kinds: [
    { key: "single_promise", label: "Single promise to pay", maxInstallments: 1, maxSpanDays: 30, active: true },
    { key: "installments", label: "Payment plan in installments", maxInstallments: 12, maxSpanDays: 365, active: true },
  ],
};

describe("collections.rules form", () => {
  it("round-trips the default stages, money as minor-unit digits", () => {
    const form = rulesToForm(DEFAULT_RULES, "KES");
    expect(form.stages[0]).toMatchObject({ key: "reminder", minBalance: "0.01", minDaysOverdue: "7" });
    const back = rulesFromForm(form, "KES");
    expect(back).toEqual({ ok: true, value: DEFAULT_RULES });
  });

  it("keeps a stage's categories and optional template", () => {
    const value = { enabled: true, stages: [{ ...DEFAULT_RULES.stages[0], categoryIds: ["11111111-1111-4111-8111-111111111111"], template: "custom.reminder", minBalance: "50000" }] };
    const back = rulesFromForm(rulesToForm(value, "KES"), "KES");
    expect(back).toEqual({ ok: true, value });
  });

  it("refuses a bad key, a missing name, a zero balance, text for days and a repeated key", () => {
    const base = { ...emptyStage(), key: "ok", name: "Ok" };
    expect(rulesFromForm({ enabled: false, stages: [{ ...base, key: "Bad Key" }] }, "KES")).toMatchObject({ ok: false });
    expect(rulesFromForm({ enabled: false, stages: [{ ...base, name: " " }] }, "KES")).toMatchObject({ ok: false });
    expect(rulesFromForm({ enabled: false, stages: [{ ...base, minBalance: "0" }] }, "KES")).toMatchObject({ ok: false });
    expect(rulesFromForm({ enabled: false, stages: [{ ...base, minDaysOverdue: "soon" }] }, "KES")).toMatchObject({ ok: false });
    const twice = rulesFromForm({ enabled: false, stages: [base, base] }, "KES");
    expect(twice).toMatchObject({ ok: false });
    // The same key for different categories is allowed.
    expect(rulesFromForm({ enabled: false, stages: [base, { ...base, categoryIds: ["c1"] }] }, "KES").ok).toBe(true);
  });

  it("warns when a stage starts earlier than the one above it", () => {
    const a = { ...emptyStage(), key: "a", name: "A", minDaysOverdue: "30" };
    const b = { ...emptyStage(), key: "b", name: "B", minDaysOverdue: "10" };
    expect(stageOrderWarnings([a, b])).toHaveLength(1);
    expect(stageOrderWarnings([b, a])).toHaveLength(0);
  });
});

describe("collections.commitments form", () => {
  it("round-trips the defaults", () => {
    expect(commitmentsFromForm(commitmentsToForm(DEFAULT_COMMITMENTS))).toEqual({ ok: true, value: DEFAULT_COMMITMENTS });
  });

  it("refuses no kinds, a repeated key, a bad grace and out-of-range limits", () => {
    const form = commitmentsToForm(DEFAULT_COMMITMENTS);
    expect(commitmentsFromForm({ ...form, kinds: [] })).toMatchObject({ ok: false });
    expect(commitmentsFromForm({ ...form, kinds: [form.kinds[0]!, form.kinds[0]!] })).toMatchObject({ ok: false });
    expect(commitmentsFromForm({ ...form, graceDays: "31" })).toMatchObject({ ok: false });
    expect(commitmentsFromForm({ ...form, kinds: [{ ...emptyKind(), key: "x", label: "X", maxInstallments: "61" }] })).toMatchObject({ ok: false });
    expect(commitmentsFromForm({ ...form, kinds: [{ ...emptyKind(), key: "x", label: "X" }] }).ok).toBe(true);
  });
});

describe("reconnection fee and imported arrears (policy fields)", () => {
  it("keeps the fee off by default and round-trips it", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.collectionsReconnection]!;
    const off = { fee: { enabled: false, chargeItemCode: null, invoiceTypeCode: null } };
    expect(valueFromForm(spec, valueToForm(spec, off, "KES"), "KES", off)).toEqual({ ok: true, value: off });
    const on = { fee: { enabled: true, chargeItemCode: "RECONNECT", invoiceTypeCode: "FEE" } };
    expect(valueFromForm(spec, valueToForm(spec, on, "KES"), "KES", on)).toEqual({ ok: true, value: on });
  });

  it("is off by default for imported arrears and is a single switch", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.collectionsImported]!;
    expect(valueFromForm(spec, valueToForm(spec, { enabled: false }, "KES"), "KES", {})).toEqual({ ok: true, value: { enabled: false } });
    expect(valueFromForm(spec, { enabled: "true" }, "KES", {})).toEqual({ ok: true, value: { enabled: true } });
    expect(spec.description).toMatch(/legacy/i);
  });

  it("lets the settings action accept all four keys and describes each version", () => {
    for (const key of COLLECTIONS_KEYS) expect(POLICY_KEY_LIST).toContain(key);
    expect(summarizeCollections(POLICY_KEYS.collectionsRules, DEFAULT_RULES)).toBe("Daily run off; 4 stages");
    expect(summarizeCollections(POLICY_KEYS.collectionsCommitments, DEFAULT_COMMITMENTS)).toBe("2 kinds; grace 2 days");
    expect(summarizeCollections(POLICY_KEYS.collectionsImported, { enabled: true })).toBe("Imported arrears collected");
    expect(summarizeCollections(POLICY_KEYS.collectionsReconnection, { fee: { enabled: false } })).toContain("charge a reconnection fee");
  });
});
