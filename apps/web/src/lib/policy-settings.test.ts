import { describe, expect, it } from "vitest";
import { POLICY_KEYS, POLICY_SPECS, triggersSpecFor, triggersValueFor, outcomesFromForm, outcomesToForm, schedulesFromForm, schedulesToForm, summarizePolicy, valueFromForm, valueToForm } from "./policy-settings";

// The defaults the API registers (packages/api/src/modules/billing and metering settings).
const DEFAULTS: Record<string, unknown> = {
  [POLICY_KEYS.billingPolicy]: { tierScaling: "by_period", estimateAverageOf: 3, estimateFallbackUnits: null, outlierCeilingUnitsPerMonth: 300, meterDigits: 4, estimateMethod: "median", estimateTrim: 0.2, estimateFixedMinimum: null, noneAction: "hold", outlierFactor: 3, usageInvoiceTypeCode: "usage" },
  [POLICY_KEYS.billingCycle]: { trigger: "batch", frequency: "monthly" },
  [POLICY_KEYS.billingReview]: { bulkApproveBelow: "1000000", individualAbove: "5000000", sampleRate: 0.05, sampleMinimum: 3 },
  [POLICY_KEYS.billingFinalBill]: { timing: "immediate" },
  [POLICY_KEYS.billingCorrections]: { graceWindow: { basis: "invoice_due_date", days: 30 }, largeDeviation: { percent: 50, amount: "0" }, creditTemplate: "c {amount}", debitTemplate: "d {amount}" },
  [POLICY_KEYS.revenueProtection]: { backBillMaxMonths: 12, backBillRequiresApproval: true },
  [POLICY_KEYS.meteringValidation]: { highFactor: 3, lowFactor: 0, historyIntervals: 3, maxUnitsPerDay: null, rolloverMaxFraction: 0.5 },
  [POLICY_KEYS.meteringMisses]: { revisitAfter: 2, selfReadPromptAfter: 2, escalateAfter: 4, maxConsecutiveEstimates: null },
  [POLICY_KEYS.meteringZero]: { streakAfter: 3 },
  [POLICY_KEYS.communicationsDelivery]: { maxAttempts: 5, retryBackoffMinutes: 2, holdMinutes: 15, pollAfterMinutes: 15, giveUpAfterHours: 72, batch: 100 },
  [POLICY_KEYS.communicationsTriggers]: {
    billReady: { enabled: true },
    readingReminder: { enabled: true },
    resend: { allowed: true, maxPerInvoice: 3, chargeCustomer: false },
    optOutKeywords: ["STOP", "STOP ALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "ACHA"],
    optInKeywords: ["START", "UNSTOP", "YES"],
  },
  [POLICY_KEYS.communicationsWallet]: { lowBalanceThreshold: 0, currency: "KES", varianceTolerance: 0 },
  [POLICY_KEYS.communicationsReminderFee]: { enabled: false, amount: 0, currency: "KES", mode: "confirmed_delivery" },
  [POLICY_KEYS.portalReadingDispute]: { windowDays: 14, photoRequired: true, perDayLimit: 10 },
  [POLICY_KEYS.paymentsPortalPay]: { minAmount: 1000, maxAmount: 15000000, perIdentityPerHour: 5, perAccountPerHour: 10 },
  [POLICY_KEYS.portalSecurity]: {
    otp: { length: 6, ttlMinutes: 10, maxAttempts: 5, resendAfterSeconds: 30 },
    limits: { otpPerPhone: 5, otpPerAddress: 30, otpPerOrganization: 500, failuresPerAddress: 20, failuresPerPhone: 15, claimsPerIdentity: 10, claimsPerAddress: 30 },
    session: { ttlHours: 720 },
    claim: { ttlHours: 72, requireOtp: true },
  },
};

describe("policy settings forms", () => {
  for (const [key, value] of Object.entries(DEFAULTS)) {
    it(`${key} round-trips its default`, () => {
      const spec = POLICY_SPECS[key]!;
      const result = valueFromForm(spec, valueToForm(spec, value, "KES"), "KES");
      expect(result).toEqual({ ok: true, value });
    });
  }

  it("the final bill timing is a choice between immediate and review", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.billingFinalBill]!;
    expect(spec.fields.map((f) => f.path)).toEqual(["timing"]);
    expect(spec.fields[0]!.options!.map((o) => o.value)).toEqual(["immediate", "review"]);
    const form = valueToForm(spec, { timing: "review" }, "KES");
    expect(valueFromForm(spec, form, "KES")).toEqual({ ok: true, value: { timing: "review" } });
  });

  it("shows minor units as money and stores digits", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.billingReview]!;
    const form = valueToForm(spec, DEFAULTS[POLICY_KEYS.billingReview], "KES");
    expect(form.bulkApproveBelow).toBe("10000.00");
    const edited = valueFromForm(spec, { ...form, bulkApproveBelow: "2,500.50" }, "KES");
    expect(edited).toEqual({ ok: true, value: expect.objectContaining({ bulkApproveBelow: "250050" }) });
  });

  it("refuses an individual threshold under the bulk one", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.billingReview]!;
    const form = { ...valueToForm(spec, DEFAULTS[POLICY_KEYS.billingReview], "KES"), individualAbove: "1.00" };
    expect(valueFromForm(spec, form, "KES").ok).toBe(false);
  });

  it("finds out-of-range and missing values", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.meteringMisses]!;
    const form = { ...valueToForm(spec, DEFAULTS[POLICY_KEYS.meteringMisses], "KES"), revisitAfter: "99", escalateAfter: "" };
    const result = valueFromForm(spec, form, "KES");
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.problems).toHaveLength(2);
  });

  it("keeps a nullable field null when emptied and stores a number when filled", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.meteringValidation]!;
    const form = { ...valueToForm(spec, DEFAULTS[POLICY_KEYS.meteringValidation], "KES"), maxUnitsPerDay: "12.5" };
    expect(valueFromForm(spec, form, "KES")).toMatchObject({ ok: true, value: { maxUnitsPerDay: 12.5 } });
  });

  it("reads opt-out words as a comma list and refuses a fee switched on with no amount", () => {
    const triggers = POLICY_SPECS[POLICY_KEYS.communicationsTriggers]!;
    const form = { ...valueToForm(triggers, DEFAULTS[POLICY_KEYS.communicationsTriggers], "KES"), optOutKeywords: "stop, Acha ,stop" };
    expect(valueFromForm(triggers, form, "KES")).toMatchObject({ ok: true, value: { optOutKeywords: ["stop", "Acha"] } });
    const fee = POLICY_SPECS[POLICY_KEYS.communicationsReminderFee]!;
    expect(valueFromForm(fee, { ...valueToForm(fee, DEFAULTS[POLICY_KEYS.communicationsReminderFee], "KES"), enabled: "true" }, "KES").ok).toBe(false);
    expect(valueFromForm(fee, { ...valueToForm(fee, DEFAULTS[POLICY_KEYS.communicationsReminderFee], "KES"), enabled: "true", amount: "150" }, "KES")).toMatchObject({ ok: true, value: { enabled: true, amount: 150 } });
  });

  it("the triggers setting lists each invoice type, shows materials off by default and stores the choices (N-01)", () => {
    const types = [
      { code: "usage", name: "Monthly usage" },
      { code: "materials", name: "Materials" },
    ];
    const spec = triggersSpecFor(POLICY_SPECS[POLICY_KEYS.communicationsTriggers]!, types);
    expect(spec.fields.map((f) => f.path).slice(0, 4)).toEqual(["billReady.enabled", "billReady.invoiceTypes.usage", "billReady.invoiceTypes.materials", "readingReminder.enabled"]);
    // A stored value that predates the field (no invoiceTypes): usage on, materials off.
    const stored = DEFAULTS[POLICY_KEYS.communicationsTriggers];
    const form = valueToForm(spec, triggersValueFor(stored, types), "KES");
    expect(form["billReady.invoiceTypes.usage"]).toBe("true");
    expect(form["billReady.invoiceTypes.materials"]).toBe("false");
    // Turn materials on, usage off, and keep a code the form does not list.
    const base = { ...(stored as object), billReady: { enabled: true, invoiceTypes: { legacy_type: false } } };
    const result = valueFromForm(spec, { ...form, "billReady.invoiceTypes.materials": "true", "billReady.invoiceTypes.usage": "false" }, "KES", base);
    expect(result).toMatchObject({ ok: true, value: { billReady: { enabled: true, invoiceTypes: { legacy_type: false, materials: true, usage: false } } } });
    // An unrelated save (no invoice type touched) stores no choice for a type that is still on its default.
    const untouched = valueFromForm(spec, { ...form, optOutKeywords: "stop" }, "KES", stored);
    expect(untouched).toMatchObject({ ok: true, value: { billReady: { enabled: true, invoiceTypes: {} } } });
    // Without invoice types (no Tariffs) the spec and value are unchanged.
    expect(triggersSpecFor(POLICY_SPECS[POLICY_KEYS.communicationsTriggers]!, [])).toBe(POLICY_SPECS[POLICY_KEYS.communicationsTriggers]);
  });

  it("the complaints setting edits its numbers and keeps the categories it does not edit", () => {
    const spec = POLICY_SPECS[POLICY_KEYS.portalComplaints]!;
    const stored = { categories: [{ key: "leak", label: "Leak" }], assignWithinHours: 24, resolveWithinDays: 7, perDayLimit: 10 };
    const form = { ...valueToForm(spec, stored, "KES"), resolveWithinDays: "5" };
    expect(valueFromForm(spec, form, "KES", stored)).toEqual({ ok: true, value: { ...stored, resolveWithinDays: 5 } });
  });

  it("outcome mapping stores only overrides", () => {
    const form = outcomesToForm({ meter_faulty: "estimate" });
    expect(form.meter_faulty).toBe("estimate");
    expect(form.read_ok).toBe("");
    expect(outcomesFromForm(form)).toEqual({ ok: true, value: { meter_faulty: "estimate" } });
    expect(outcomesFromForm(outcomesToForm({}))).toEqual({ ok: true, value: {} });
  });

  it("bulk schedules check the DMA, days and date, one schedule per DMA", () => {
    const rows = schedulesToForm({ schedules: [{ dmaId: "a", everyDays: 30, startDate: "2026-01-01" }] });
    expect(schedulesFromForm(rows)).toEqual({ ok: true, value: { schedules: [{ dmaId: "a", everyDays: 30, startDate: "2026-01-01" }] } });
    expect(schedulesFromForm([...rows, { dmaId: "a", everyDays: "0", startDate: "" }]).ok).toBe(false);
  });

  it("saving the bulk schedules form keeps the task mode, end date and assignee it does not edit", () => {
    const stored = { schedules: [{ dmaId: "a", everyDays: 1, startDate: "2026-01-01", mode: "repeating", endDate: "2026-03-01", assigneeUserId: "u" }] };
    const rows = schedulesToForm(stored);
    expect(schedulesFromForm(rows.map((r) => ({ ...r, everyDays: "2" })))).toEqual({ ok: true, value: { schedules: [{ ...stored.schedules[0], everyDays: 2 }] } });
  });

  it("summarises a version in a line", () => {
    expect(summarizePolicy(POLICY_KEYS.billingCycle, DEFAULTS[POLICY_KEYS.billingCycle])).toContain("trigger: Batch");
    expect(summarizePolicy(POLICY_KEYS.meteringOutcomes, { meter_faulty: "estimate" })).toBe("1 outcome changed from the default");
  });
});
