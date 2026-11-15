import { billReadySendsFor } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { triggersSetting, triggersSettingSchema } from "../settings";

describe("communications.triggers stored before per-invoice-type bill messages (N-01)", () => {
  const oldShape = {
    billReady: { enabled: true },
    readingReminder: { enabled: true },
    resend: { allowed: true, maxPerInvoice: 3, chargeCustomer: false },
    optOutKeywords: ["STOP"],
    optInKeywords: ["START"],
  };

  it("parses the old shape with no invoice type choices: monthly sends, materials does not", () => {
    const parsed = triggersSettingSchema.parse(oldShape);
    expect(parsed.billReady).toEqual({ enabled: true, invoiceTypes: {} });
    expect(billReadySendsFor(parsed.billReady.invoiceTypes, "usage")).toBe(true);
    expect(billReadySendsFor(parsed.billReady.invoiceTypes, "materials")).toBe(false);
  });

  it("parses the oldest shapes and the registered default", () => {
    expect(triggersSettingSchema.parse({}).billReady.invoiceTypes).toEqual({});
    expect(triggersSettingSchema.parse({ billReady: {} }).billReady).toEqual({ enabled: true, invoiceTypes: {} });
    expect(triggersSetting.default.billReady.invoiceTypes).toEqual({});
  });

  it("refuses a malformed code or a non-boolean choice", () => {
    expect(triggersSettingSchema.safeParse({ billReady: { invoiceTypes: { "Bad Code": true } } }).success).toBe(false);
    expect(triggersSettingSchema.safeParse({ billReady: { invoiceTypes: { usage: "yes" } } }).success).toBe(false);
  });
});
