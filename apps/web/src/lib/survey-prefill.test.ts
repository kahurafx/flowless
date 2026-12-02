import { describe, expect, it } from "vitest";
import { surveyPrefill } from "./survey-prefill";

const base = { customerName: "Wanjiru", notes: null, address: "Plot 12", location: null, schemeId: null, zoneId: null, dmaId: null };

describe("survey job prefill (C-05, W-01)", () => {
  it("carries the narrowest area of the application", () => {
    expect(surveyPrefill({ ...base, schemeId: "s", zoneId: "z", dmaId: "d" }).areaId).toBe("d");
    expect(surveyPrefill({ ...base, schemeId: "s", zoneId: "z" }).areaId).toBe("z");
    expect(surveyPrefill({ ...base, schemeId: "s" }).areaId).toBe("s");
  });

  it("leaves the area empty when the enquiry has no place yet, and GPS empty without a position", () => {
    const p = surveyPrefill(base);
    expect(p).toMatchObject({ areaId: "", lat: "", lng: "", locationNote: "Plot 12", description: "", title: "Connection survey: Wanjiru" });
    expect(surveyPrefill({ ...base, location: { lat: -1.2, lng: 36.9 } })).toMatchObject({ lat: "-1.2", lng: "36.9" });
  });
});
