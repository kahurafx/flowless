import { describe, expect, it } from "vitest";
import { POLICY_KEYS, POLICY_KEY_LIST, summarizePolicy } from "./policy-settings";
import { noticesOutcome, noticesToForm } from "./work-order-notices";

describe("job assignment notices (W-02, K-07)", () => {
  it("is one of the settings the web may save", () => {
    expect(POLICY_KEY_LIST).toContain("work-orders.notifications");
  });

  it("reads a stored value with the setting's defaults: in-app on, SMS off", () => {
    expect(noticesToForm(undefined)).toEqual({ inApp: true, sms: false });
    expect(noticesToForm({})).toEqual({ inApp: true, sms: false });
    expect(noticesToForm({ inApp: false, sms: true })).toEqual({ inApp: false, sms: true });
  });

  it("says what each of the four choices does, both off included", () => {
    const all = [true, false].flatMap((inApp) => [true, false].map((sms) => noticesOutcome({ inApp, sms })));
    expect(new Set(all).size).toBe(4);
    expect(noticesOutcome({ inApp: false, sms: false })).toContain("nobody is told");
  });

  it("summarizes a version for the history", () => {
    expect(summarizePolicy(POLICY_KEYS.workOrdersNotifications, { inApp: true, sms: true })).toBe("In-app notice and SMS");
    expect(summarizePolicy(POLICY_KEYS.workOrdersNotifications, { inApp: false, sms: false })).toBe("Nobody is told");
  });
});
