import { PAYMENT_CHANNELS, PAYMENT_STATES, RECONCILIATION_KINDS } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { POLICY_SPECS, POLICY_KEYS, valueFromForm, valueToForm } from "./policy-settings";
import {
  CREDENTIAL_FIELDS,
  PAYMENT_CHANNEL_LABELS,
  PAYMENT_STATE_LABELS,
  RECONCILIATION_KIND_LABELS,
  ageText,
  ageTone,
  callbackUrls,
  credentialsFromForm,
  deliveryLine,
  detailText,
  expiryFromDate,
  isAcceptableKind,
  paymentActions,
  queueRange,
  rateLimitFrom,
  statementHint,
} from "./payments-view";

describe("labels cover every value", () => {
  it("has a label for every state, channel and reconciliation kind", () => {
    for (const s of PAYMENT_STATES) expect(PAYMENT_STATE_LABELS[s]).toBeTruthy();
    for (const c of PAYMENT_CHANNELS) expect(PAYMENT_CHANNEL_LABELS[c]).toBeTruthy();
    for (const k of RECONCILIATION_KINDS) expect(RECONCILIATION_KIND_LABELS[k]).toBeTruthy();
  });
});

describe("what can be done to a payment (wayfinding)", () => {
  it("offers retry on matched and posted, assign on suspense only, cancel on posted only", () => {
    expect(paymentActions("matched")).toMatchObject({ retryPosting: true, assign: false, cancelReceipt: false, reverse: true });
    expect(paymentActions("unmatched")).toMatchObject({ assign: true, retryPosting: false, reverse: true });
    expect(paymentActions("allocated")).toMatchObject({ cancelReceipt: true, retryPosting: true });
    expect(paymentActions("reversed")).toEqual({ retryPosting: false, reverse: false, assign: false, cancelReceipt: false });
    expect(paymentActions("duplicate").reverse).toBe(false);
  });

  it("lets staff accept provider differences but never ledger ones", () => {
    expect(isAcceptableKind("amount_mismatch")).toBe(true);
    expect(isAcceptableKind("ledger_mismatch")).toBe(false);
    expect(isAcceptableKind("matched")).toBe(false);
  });
});

describe("age", () => {
  it("writes hours, then days", () => {
    expect(ageText(0)).toBe("under 1 h");
    expect(ageText(5)).toBe("5 h");
    expect(ageText(48)).toBe("2 d");
    expect(ageText(51)).toBe("2 d 3 h");
  });
  it("gets louder with age", () => {
    expect(ageTone(2)).toBe("secondary");
    expect(ageTone(30)).toBe("warning");
    expect(ageTone(100)).toBe("destructive");
  });
});

describe("provider credentials form", () => {
  it("names the required fields that are empty and leaves optional ones out", () => {
    const bad = credentialsFromForm("mpesa", { environment: "sandbox" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.problems).toContain("Shortcode is required");
    const form = { environment: "sandbox", shortcode: "174379", shortcodeType: "paybill", consumerKey: "key-12345", consumerSecret: "secret-12345", passkey: "passkey-12345", validationEnabled: "true", currency: "kes" };
    const ok = credentialsFromForm("mpesa", form);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value).toMatchObject({ shortcode: "174379", validationEnabled: true, currency: "KES" });
      expect("tillNumber" in ok.value).toBe(false);
    }
  });

  it("covers the three providers", () => {
    expect(Object.keys(CREDENTIAL_FIELDS)).toEqual(["mpesa", "bank", "card"]);
  });

  it("builds the callback URLs from the base and token", () => {
    const urls = callbackUrls("mpesa", "https://app.example.com/", "org.secret");
    expect(urls.map((u) => u.url)).toEqual([
      "https://app.example.com/api/payments/mpesa/org.secret/validation",
      "https://app.example.com/api/payments/mpesa/org.secret/confirmation",
      "https://app.example.com/api/payments/mpesa/org.secret/stk",
    ]);
    expect(callbackUrls("bank", "https://x.test", "t")[0]!.url).toBe("https://x.test/api/payments/bank/t/events");
  });
});

describe("API key and webhook inputs", () => {
  const now = new Date("2026-01-10T00:00:00Z");
  it("reads an expiry date and refuses the past", () => {
    expect(expiryFromDate("", now, "UTC")).toEqual({ ok: true, value: null });
    expect(expiryFromDate("2025-12-31", now, "UTC").ok).toBe(false);
    expect(expiryFromDate("tomorrow", now, "UTC").ok).toBe(false);
    expect(expiryFromDate("2026-02-30", now, "UTC").ok).toBe(false);
  });
  it("expires at the end of that day in the organization's time zone", () => {
    expect(expiryFromDate("2026-11-30", now, "Africa/Nairobi")).toEqual({ ok: true, value: new Date("2026-11-30T20:59:59.999Z") });
    // At 00:30 on 1 December in Nairobi, 30 November is over although UTC is still on it.
    expect(expiryFromDate("2026-11-30", new Date("2026-11-30T21:30:00Z"), "Africa/Nairobi").ok).toBe(false);
    // West of UTC the day ends later than the UTC one.
    expect(expiryFromDate("2026-11-30", new Date("2026-12-01T02:00:00Z"), "America/New_York")).toEqual({ ok: true, value: new Date("2026-12-01T04:59:59.999Z") });
  });
  it("filters the payment queue by whole days of the organization", () => {
    expect(queueRange("2026-12-01", "2026-12-01", "Africa/Nairobi")).toEqual({ from: new Date("2026-11-30T21:00:00.000Z"), to: new Date("2026-12-01T20:59:59.999Z") });
    expect(queueRange("nonsense", undefined, "Africa/Nairobi")).toEqual({});
  });
  it("reads a rate limit as a whole number from 1 to 10000", () => {
    expect(rateLimitFrom("60")).toBe(60);
    expect(rateLimitFrom("0")).toBeNull();
    expect(rateLimitFrom("1.5")).toBeNull();
    expect(rateLimitFrom("10001")).toBeNull();
  });
  it("describes a delivery", () => {
    expect(deliveryLine({ status: "delivered", attempts: 1, lastStatusCode: 200, lastError: null })).toBe("Delivered after 1 attempt");
    expect(deliveryLine({ status: "pending", attempts: 2, lastStatusCode: 500, lastError: null })).toBe("Retrying after 2 attempts: HTTP 500");
    expect(deliveryLine({ status: "failed", attempts: 6, lastStatusCode: null, lastError: "timeout" })).toBe("Gave up after 6 attempts: timeout");
  });
});

describe("statement hint and detail text", () => {
  it("says what the CSV should look like", () => {
    expect(statementHint(null)).toMatch(/not been set/);
    const hint = statementHint({ delimiter: ",", hasHeader: true, dateFormat: "DD/MM/YYYY", columns: { reference: "Ref", amount: "Amount" } });
    expect(hint).toContain("header row first");
    expect(hint).toContain('reference: "Ref"');
  });
  it("turns a stored detail into a line", () => {
    expect(detailText({ reason: "No such account" })).toBe("No such account");
    expect(detailText({ a: 1, b: "x", c: { no: true } })).toBe("a: 1, b: x");
    expect(detailText(null)).toBe("");
  });
});

describe("payments settings forms", () => {
  const spec = (key: string) => POLICY_SPECS[key]!;
  it("round-trips the receipt and polling settings", () => {
    const receipts = { prefix: "RCT-", width: 6, start: 1 };
    const back = valueFromForm(spec(POLICY_KEYS.paymentsReceipts), valueToForm(spec(POLICY_KEYS.paymentsReceipts), receipts, "KES"), "KES", receipts);
    expect(back).toEqual({ ok: true, value: receipts });
    const polling = { enabled: true, minAgeMinutes: 5, giveUpAfterHours: 48, batch: 50 };
    expect(valueFromForm(spec(POLICY_KEYS.paymentsPolling), valueToForm(spec(POLICY_KEYS.paymentsPolling), polling, "KES"), "KES", polling)).toEqual({ ok: true, value: polling });
  });

  it("leaves optional statement columns out instead of storing null", () => {
    const stored = { channel: "bank", currency: "KES", delimiter: ",", hasHeader: true, skipLines: 0, dateFormat: "YYYY-MM-DD", columns: { reference: "Reference", amount: "Amount", date: "Date", accountReference: "Account" } };
    const form = valueToForm(spec(POLICY_KEYS.paymentsStatementFormat), stored, "KES");
    form["columns.accountReference"] = "";
    form["columns.narrative"] = "Details";
    const built = valueFromForm(spec(POLICY_KEYS.paymentsStatementFormat), form, "KES", stored);
    expect(built.ok).toBe(true);
    if (built.ok) {
      const columns = (built.value as { columns: Record<string, unknown> }).columns;
      expect("accountReference" in columns).toBe(false);
      expect(columns.narrative).toBe("Details");
      expect(JSON.stringify(built.value)).not.toContain("null");
    }
  });

  it("builds fee rules per channel, and drops an emptied rule", () => {
    const stored = { feeRules: { bank: { bps: 50, fixed: 0 } }, toleranceMinor: 0, autoReconcile: true };
    const form = valueToForm(spec(POLICY_KEYS.paymentsReconciliation), stored, "KES");
    expect(form["feeRules.bank.bps"]).toBe("50");
    form["feeRules.mpesa_c2b.bps"] = "100";
    form["feeRules.mpesa_c2b.fixed"] = "0";
    form["feeRules.bank.bps"] = "";
    form["feeRules.bank.fixed"] = "";
    const built = valueFromForm(spec(POLICY_KEYS.paymentsReconciliation), form, "KES", stored);
    expect(built).toEqual({ ok: true, value: { feeRules: { mpesa_c2b: { bps: 100, fixed: 0 } }, toleranceMinor: 0, autoReconcile: true } });
  });
});
