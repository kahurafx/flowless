import { NRW_BALANCE_FLAGS, NRW_BALANCE_STATUSES, NRW_LOSS_CODES, NRW_LOSS_STATUSES } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import {
  bulkMetersOf,
  detailFacts,
  inputNotesOf,
  componentTotals,
  computeMessage,
  flagReasons,
  coverageNote,
  formatBalanceVolume,
  formatCoverage,
  missingInputReason,
  formatNrwPercent,
  formatVolume,
  LOSS_LABELS,
  LOSS_STATUS_LABELS,
  NRW_FLAG_REASONS,
  NRW_STATUS_LABELS,
  NRW_STATUS_MEANINGS,
  runAge,
  trendBounds,
  trendPoints,
  trendSummary,
  windowLabel,
} from "./nrw-view";

describe("labels", () => {
  it("cover every shared vocabulary", () => {
    for (const s of NRW_BALANCE_STATUSES) {
      expect(NRW_STATUS_LABELS[s]).toBeTruthy();
      expect(NRW_STATUS_MEANINGS[s]).toBeTruthy();
    }
    for (const f of NRW_BALANCE_FLAGS) expect(NRW_FLAG_REASONS[f]).toMatch(/\.$/);
    for (const c of NRW_LOSS_CODES) expect(LOSS_LABELS[c]).toBeTruthy();
    for (const s of NRW_LOSS_STATUSES) expect(LOSS_STATUS_LABELS[s]).toBeTruthy();
  });
  it("names a flag it does not know instead of dropping it", () => {
    expect(flagReasons(["low_coverage", "brand_new_flag"])).toEqual([NRW_FLAG_REASONS.low_coverage, "Noted: brand new flag."]);
  });
});

describe("missing inputs (U-953)", () => {
  it("says a missing volume is unavailable and formats a measured zero as zero", () => {
    expect(formatBalanceVolume(null, "en")).toBe("Unavailable");
    expect(formatBalanceVolume("0.000", "en")).toBe("0.000 m³");
  });
  it("names the missing input", () => {
    expect(missingInputReason(["bulk_incomplete", "bulk_stale"], "systemInput")).toBe(NRW_FLAG_REASONS.bulk_incomplete);
    expect(missingInputReason(["billing_unlicensed"], "billed")).toBe(NRW_FLAG_REASONS.billing_unlicensed);
    expect(missingInputReason(["zero_net_input"], "systemInput")).toBeUndefined();
  });
  it("gives a bulk meter that measured no day no volume, also on an older run", () => {
    const meters = bulkMetersOf({ bulkMeters: [{ serial: "a", volume: 0, coveredDays: 0 }, { serial: "b", volume: 0, coveredDays: 28 }] });
    expect(meters.map((m) => m.volume)).toEqual([null, 0]);
  });
});

describe("numbers", () => {
  it("formats a volume from its exact text, with the sign", () => {
    expect(formatVolume("1234567.5", "en")).toBe("1,234,567.500 m³");
    expect(formatVolume("-12.500", "en")).toBe("-12.500 m³");
    expect(formatVolume("12345678901234.123", "en")).toBe("12,345,678,901,234.123 m³");
    expect(formatVolume(null, "en")).toBe("n/a");
  });
  it("shows n/a for no percent, a rough figure for low coverage and a signed one when negative", () => {
    expect(formatNrwPercent(null, "incomplete", "en")).toBe("n/a");
    expect(formatNrwPercent("12.3456", "incomplete", "en")).toBe("n/a");
    expect(formatNrwPercent("12.3456", "ok", "en")).toBe("12.3%");
    expect(formatNrwPercent("12.3456", "low_coverage", "en")).toBe("about 12%");
    expect(formatNrwPercent("-5.2000", "negative", "en")).toBe("-5.2%");
  });
  it("says which coverage an older run holds, and shows the actual-only share beside the new one", () => {
    expect(coverageNote({ coverageCountsAssumed: true, actualShare: "0.2000" }, "en")).toBe("20% actual bills");
    expect(coverageNote({ coverageCountsAssumed: false, actualShare: "0.2000" }, "en")).toBe("actual bills only (older run)");
    expect(flagReasons(["assumption_heavy"])[0]).toContain("Assumed consumption is more than");
  });

  it("shows coverage as a percent", () => {
    expect(formatCoverage("0.8000", "en")).toBe("80%");
    expect(formatCoverage("0.8125", "en")).toBe("81.3%");
    expect(formatCoverage(null, "en")).toBe("n/a");
  });
  it("words a window and a run age", () => {
    expect(windowLabel("2025-02-01", "2025-02-28", "en")).toBe("Feb 1, 2025 to Feb 28, 2025");
    expect(runAge(new Date("2025-03-01T10:00:00Z"), new Date("2025-03-01T20:00:00Z"), "UTC").label).toBe("Today");
    expect(runAge(new Date("2025-03-01T10:00:00Z"), new Date("2025-03-04T10:00:00Z"), "UTC").label).toBe("3 days ago");
  });
  it("counts a run's age in the organization's calendar days", () => {
    // 23:30 on 30 November and 00:30 on 1 December in Nairobi: one hour apart, but yesterday.
    expect(runAge(new Date("2026-11-30T20:30:00Z"), new Date("2026-11-30T21:30:00Z"), "Africa/Nairobi").label).toBe("1 day ago");
    // 00:30 and 23:30 on 1 December in Nairobi: two UTC days, one Nairobi day.
    expect(runAge(new Date("2026-11-30T21:30:00Z"), new Date("2026-12-01T20:30:00Z"), "Africa/Nairobi").label).toBe("Today");
  });
});

describe("loss totals", () => {
  const c = (code: string, category: string, volume: string | null) => ({ code, category, volume, status: volume === null ? "unavailable" : "assumed", source: "", detail: {} });
  it("adds only what is available, exactly, and lists what is not", () => {
    const t = componentTotals([c("unauthorised_consumption", "apparent", "30.100"), c("meter_inaccuracy", "apparent", "0.200"), c("data_handling", "apparent", null), c("real_losses", "real", "469.700")]);
    expect(t).toEqual({ apparent: "30.300", real: "469.700", apparentUnavailable: ["data_handling"] });
  });
  it("has no apparent total when nothing is available, and keeps a negative real remainder", () => {
    expect(componentTotals([c("meter_inaccuracy", "apparent", null), c("real_losses", "real", "-4.000")])).toEqual({ apparent: null, real: "-4.000", apparentUnavailable: ["meter_inaccuracy"] });
    expect(componentTotals([])).toEqual({ apparent: null, real: null, apparentUnavailable: [] });
  });
});

describe("trend", () => {
  const history = [
    { windowFrom: "2025-03-01", windowTo: "2025-03-31", nrwPercent: "-3.0000", status: "negative" },
    { windowFrom: "2025-02-01", windowTo: "2025-02-28", nrwPercent: null, status: "incomplete" },
    { windowFrom: "2025-01-01", windowTo: "2025-01-31", nrwPercent: "30.5000", status: "ok" },
  ];
  it("runs oldest to newest and leaves a gap, not a zero, where there is no figure", () => {
    const p = trendPoints(history);
    expect(p.map((x) => x.windowTo)).toEqual(["2025-01-31", "2025-02-28", "2025-03-31"]);
    expect(p.map((x) => x.percent)).toEqual([30.5, null, -3]);
  });
  it("keeps zero and negatives inside the axis", () => {
    expect(trendBounds(trendPoints(history))).toEqual({ min: -10, max: 40 });
    expect(trendBounds([])).toEqual({ min: 0, max: 5 });
  });
  it("summarises for a screen reader", () => {
    expect(trendSummary(trendPoints(history), "en")).toContain("1 window has no figure");
    expect(trendSummary([], "en")).toBe("No window has an NRW figure yet.");
  });
  it("does not make a low-coverage window look precise", () => {
    const low = trendPoints([{ windowFrom: "2025-02-01", windowTo: "2025-02-28", nrwPercent: "12.3456", status: "low_coverage" }, { windowFrom: "2025-01-01", windowTo: "2025-01-31", nrwPercent: "10.2000", status: "ok" }]);
    expect(trendSummary(low, "en")).toContain("10.2% in the first, about 12% in the latest");
  });
});

describe("inputs and detail", () => {
  it("reads bulk meters defensively", () => {
    expect(bulkMetersOf(null)).toEqual([]);
    expect(bulkMetersOf({ bulkMeters: [{ serial: "B-1", direction: "inlet", volume: 1000, coveredDays: 28, flags: ["stale", 3] }, 7] })).toEqual([
      { serial: "B-1", direction: "inlet", volume: 1000, coveredDays: 28, flags: ["stale"] },
      { serial: "Unknown meter", direction: "", volume: null, coveredDays: null, flags: [] },
    ]);
    expect(inputNotesOf({ minimumShare: 0.8, ambiguousCases: 2 })).toMatchObject({ minimumShare: 0.8, ambiguousCases: 2, unknownAssumedCodes: [] });
  });
  it("turns a component's detail into facts", () => {
    expect(detailFacts({ cases: 2, casesWithoutVolume: 1, apparentUnavailable: ["data_handling"] })).toEqual(["2 revenue-protection cases opened in the window", "1 of them has no assessed units, so no volume is stated", "Not counted, no data: data handling errors"]);
    expect(detailFacts(null)).toEqual([]);
  });
});

describe("compute message", () => {
  it("says whether the balance was kept or new", () => {
    expect(computeMessage({ balances: [{ replayed: true }] })).toMatch(/kept/);
    expect(computeMessage({ balances: [{ replayed: false }] })).toMatch(/new balance/);
    expect(computeMessage({ balances: [] })).toMatch(/Nothing to compute/);
  });
});
