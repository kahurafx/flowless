import { FINAL_BILL_RECOMMENDATIONS } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { bulkTargets, canAct, canIssue, parseDial, periodOf, previousPeriod, RECOMMENDATION_HELP, RECOMMENDATION_TONES, reasonOf, reviewHref, statusOf, summarizeBulk, waitedLabel } from "./final-bill-review-view";

describe("final bill review view helpers", () => {
  it("defaults to last month, across a year end", () => {
    expect(previousPeriod("2026-11-15")).toBe("2026-10");
    expect(previousPeriod("2026-01-02")).toBe("2025-12");
    expect(periodOf(undefined, "2026-03-05")).toBe("2026-02");
    expect(periodOf("2026-13", "2026-03-05")).toBe("2026-02");
    expect(periodOf("2025-07", "2026-03-05")).toBe("2025-07");
  });

  it("reads only known states and reasons from the URL", () => {
    expect(statusOf("pending")).toBe("pending");
    expect(statusOf("unqueued")).toBe("unqueued");
    expect(statusOf("bogus")).toBeUndefined();
    expect(reasonOf("no_dial")).toBe("no_dial");
    expect(reasonOf("x")).toBeUndefined();
  });

  it("covers every recommendation with a tone and an explanation", () => {
    for (const r of FINAL_BILL_RECOMMENDATIONS) {
      expect(RECOMMENDATION_TONES[r]).toBeTruthy();
      expect(RECOMMENDATION_HELP[r].length).toBeGreaterThan(10);
    }
  });

  it("parses a typed dial: empty keeps the crew's, digits only otherwise", () => {
    expect(parseDial("")).toEqual({ ok: true, dial: null });
    expect(parseDial("  ")).toEqual({ ok: true, dial: null });
    expect(parseDial("01234")).toEqual({ ok: true, dial: 1234 });
    expect(parseDial("12.5").ok).toBe(false);
    expect(parseDial("-3").ok).toBe(false);
    expect(parseDial("abc").ok).toBe(false);
  });

  it("selects only ready rows that still wait in the queue for the bulk action", () => {
    const rows = [
      { recommendation: "ready" as const, pending: { id: "a", status: "pending" } },
      { recommendation: "ready" as const, pending: { id: "b", status: "issued" } },
      { recommendation: "check_hold" as const, pending: { id: "c", status: "pending" } },
      { recommendation: "ready" as const, pending: null },
    ];
    expect(bulkTargets(rows).map((r) => r.pending?.id)).toEqual(["a"]);
    expect(canAct(rows[0]!)).toBe(true);
    expect(canAct(rows[1]!)).toBe(false);
    expect(canAct(rows[3]!)).toBe(false);
  });

  it("summarises a bulk run", () => {
    expect(summarizeBulk([{ id: "1", label: "a", outcome: "issued" }, { id: "2", label: "b", outcome: "failed", message: "x" }, { id: "3", label: "c", outcome: "replayed" }])).toBe("1 issued, 1 already issued, 1 failed");
  });

  it("ages a pending item in the organization's calendar days (B-12, NF-33)", () => {
    const waited = (raised: string, now: string) => waitedLabel(new Date(raised), new Date(now), "Africa/Nairobi");
    // 23:30 yesterday to 00:30 today in Nairobi: one hour, but one day.
    expect(waited("2026-11-30T20:30:00Z", "2026-11-30T21:30:00Z")).toBe("1 day");
    // 00:30 to 23:30 on the same Nairobi day, across the UTC date change.
    expect(waited("2026-11-30T21:30:00Z", "2026-12-01T20:30:00Z")).toBe("0 days");
    expect(waited("2026-11-01T09:00:00Z", "2026-11-15T09:00:00Z")).toBe("14 days");
    expect(waited("2026-11-20T09:00:00Z", "2026-11-15T09:00:00Z")).toBe("0 days");
  });

  it("builds the review address, leaving empty filters out", () => {
    expect(reviewHref({ period: "2026-10" })).toBe("/collections/final-bills?period=2026-10");
    expect(reviewHref({ period: "2026-10", status: "pending", reason: undefined })).toBe("/collections/final-bills?period=2026-10&status=pending");
    expect(reviewHref({})).toBe("/collections/final-bills");
  });
});

describe("needs_history", () => {
  it("cannot be issued from the list and is summarised as not billed", () => {
    expect(canIssue({ pending: { status: "pending" }, recommendation: "needs_history" })).toBe(false);
    expect(canIssue({ pending: { status: "pending" }, recommendation: "ready" })).toBe(true);
    expect(summarizeBulk([{ id: "1", label: "a", outcome: "not_billed" }])).toBe("0 issued, 1 not billed (closed as skipped)");
  });
});
