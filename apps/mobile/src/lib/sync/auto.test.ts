import { describe, expect, it } from "vitest";
import { shouldSendAfterCapture } from "./auto";

describe("readings send themselves right after capture", () => {
  const base = { online: true, signedIn: true, syncing: false, unsentBefore: 3, unsentNow: 4 };
  it("sends when a new item appears while online and idle", () => {
    expect(shouldSendAfterCapture(base)).toBe(true);
  });
  it("does not when offline, signed out, already syncing, or nothing new (a failed item does not loop)", () => {
    expect(shouldSendAfterCapture({ ...base, online: false })).toBe(false);
    expect(shouldSendAfterCapture({ ...base, signedIn: false })).toBe(false);
    expect(shouldSendAfterCapture({ ...base, syncing: true })).toBe(false);
    expect(shouldSendAfterCapture({ ...base, unsentNow: 3 })).toBe(false);
    expect(shouldSendAfterCapture({ ...base, unsentNow: 2 })).toBe(false);
  });
});
