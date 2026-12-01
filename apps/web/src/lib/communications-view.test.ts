import { CAMPAIGN_STATUSES, FALLBACK_REASONS, FALLBACK_ROUTES, MESSAGE_CHANNELS, MESSAGE_PURPOSES, MESSAGE_STATES, UNREACHED_REASONS } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import {
  CAMPAIGN_STATUS_LABELS,
  CHANNEL_LABELS,
  FALLBACK_REASON_LABELS,
  FALLBACK_ROUTE_LABELS,
  MESSAGE_STATE_LABELS,
  PURPOSE_LABELS,
  UNREACHED_REASON_LABELS,
  ageInDays,
  canResend,
  canRetry,
  placeholdersIn,
  printListFileName,
  segmentsText,
  smsCallbackUrls,
  smsCredentialsFromForm,
  stateOf,
  unreachedLabel,
} from "./communications-view";

describe("communications labels", () => {
  it("cover every value of the shared vocabulary", () => {
    for (const s of MESSAGE_STATES) expect(MESSAGE_STATE_LABELS[s]).toBeTruthy();
    for (const c of MESSAGE_CHANNELS) expect(CHANNEL_LABELS[c]).toBeTruthy();
    for (const p of MESSAGE_PURPOSES) expect(PURPOSE_LABELS[p]).toBeTruthy();
    for (const r of FALLBACK_REASONS) expect(FALLBACK_REASON_LABELS[r]).toBeTruthy();
    for (const r of FALLBACK_ROUTES) expect(FALLBACK_ROUTE_LABELS[r]).toBeTruthy();
    for (const r of UNREACHED_REASONS) expect(UNREACHED_REASON_LABELS[r]).toBeTruthy();
    for (const s of CAMPAIGN_STATUSES) expect(CAMPAIGN_STATUS_LABELS[s]).toBeTruthy();
  });

  it("reads filter values from the URL only when they are real", () => {
    expect(stateOf("failed")).toBe("failed");
    expect(stateOf("nonsense")).toBeUndefined();
    expect(unreachedLabel("wallet_hold")).toBe(UNREACHED_REASON_LABELS.wallet_hold);
    expect(unreachedLabel("something new")).toBe(UNREACHED_REASON_LABELS.not_requested);
  });

  it("offers retry only for a failed message and resend only for a bill", () => {
    expect(canRetry("failed")).toBe(true);
    expect(canRetry("delivered")).toBe(false);
    expect(canResend({ purpose: "invoice", subjectType: "invoice" })).toBe(true);
    expect(canResend({ purpose: "receipt", subjectType: "payment" })).toBe(false);
  });
});

describe("SMS provider forms", () => {
  it("builds Africa's Talking credentials: numbers become numbers, empty optional fields are left out", () => {
    const built = smsCredentialsFromForm("africastalking", { username: "sandbox", apiKey: "abcdefgh12", sandbox: "true", estimatedCost: "120", currency: "kes" });
    expect(built).toEqual({ ok: true, value: { username: "sandbox", apiKey: "abcdefgh12", sandbox: true, estimatedCost: 120, currency: "KES" } });
  });

  it("names missing required fields and refuses a non-numeric cost", () => {
    const built = smsCredentialsFromForm("africastalking", { estimatedCost: "12.5" });
    expect(built.ok).toBe(false);
    expect(built.ok === false && built.problems).toEqual(expect.arrayContaining(["Username is required", "API key is required", "Expected cost of one SMS (minor units): a whole number"]));
  });

  it("takes the fake provider with no input at all", () => {
    expect(smsCredentialsFromForm("fake", {})).toEqual({ ok: true, value: {} });
  });

  it("builds the delivery and inbound addresses from the base and the token", () => {
    const urls = smsCallbackUrls("africastalking", "https://app.example.com/", "org.secret");
    expect(urls.map((u) => u.url)).toEqual(["https://app.example.com/api/communications/africastalking/org.secret/delivery", "https://app.example.com/api/communications/africastalking/org.secret/inbound"]);
  });
});

describe("template helpers", () => {
  it("lists placeholders once, in order", () => {
    expect(placeholdersIn("Dear {{name}}, {{ amount }} {{name}}")).toEqual(["name", "amount"]);
  });
  it("describes length", () => {
    expect(segmentsText({ characters: 1, segments: 1, encoding: "gsm7" })).toBe("1 character, 1 message");
    expect(segmentsText({ characters: 90, segments: 2, encoding: "ucs2" })).toContain("special characters");
  });
  it("counts whole days", () => {
    expect(ageInDays("2026-11-01T00:00:00Z", new Date("2026-11-04T12:00:00Z"))).toBe(3);
    expect(ageInDays("2026-11-05T00:00:00Z", new Date("2026-11-04T12:00:00Z"))).toBe(0);
  });
});

describe("print list file name", () => {
  // 00:30 on 1 December in Nairobi, still 30 November in UTC.
  const instant = new Date("2026-11-30T21:30:00Z");

  it("carries the organization's day, not the UTC one", () => {
    expect(printListFileName("technician", "Africa/Nairobi", instant)).toBe("fallback-technician-2026-12-01.csv");
    expect(printListFileName("technician", "America/New_York", instant)).toBe("fallback-technician-2026-11-30.csv");
  });
});
