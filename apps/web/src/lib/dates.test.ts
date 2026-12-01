import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endOfDayIn, instantFromWallTime, wallTimeIn } from "./dates";

describe("the organization's clock in date-time inputs", () => {
  // The browser is somewhere else: nothing here may depend on its zone.
  beforeEach(() => void vi.stubEnv("TZ", "Pacific/Auckland"));
  afterEach(() => void vi.unstubAllEnvs());

  it("shows an instant on the organization's clock", () => {
    const instant = new Date("2026-11-30T21:30:00Z");
    expect(wallTimeIn(instant, "Africa/Nairobi")).toBe("2026-12-01T00:30");
    expect(wallTimeIn(instant, "America/New_York")).toBe("2026-11-30T16:30");
  });

  it("reads typed text on the organization's clock", () => {
    expect(instantFromWallTime("2026-12-01T00:30", "Africa/Nairobi")).toEqual(new Date("2026-11-30T21:30:00Z"));
    expect(instantFromWallTime("2026-11-30T16:30:00", "America/New_York")).toEqual(new Date("2026-11-30T21:30:00Z"));
  });

  it("uses the offset of the day typed across a daylight-saving change", () => {
    // New York moves from UTC-5 to UTC-4 on 8 March 2026 at 02:00.
    expect(instantFromWallTime("2026-03-08T01:30", "America/New_York")).toEqual(new Date("2026-03-08T06:30:00Z"));
    expect(instantFromWallTime("2026-03-08T03:30", "America/New_York")).toEqual(new Date("2026-03-08T07:30:00Z"));
    expect(endOfDayIn("2026-03-08", "America/New_York")).toEqual(new Date("2026-03-09T03:59:59.999Z"));
  });

  it("refuses what is not a date and time", () => {
    for (const text of ["", "nonsense", "2026-02-30T09:00", "2026-05-04T25:00"]) expect(instantFromWallTime(text, "Africa/Nairobi")).toBeNull();
  });
});
