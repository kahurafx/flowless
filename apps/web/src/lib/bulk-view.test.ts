import { describe, expect, it } from "vitest";
import { bulkSummary, defaultBulkTitle, dmasInScope, staffOptions, stillEligible, toggleId } from "./bulk-view";

describe("bulk job helpers", () => {
  it("builds the default title", () => {
    expect(defaultBulkTitle("Capture nodes", "Kahawa West")).toBe("Capture nodes in Kahawa West");
    expect(defaultBulkTitle("Capture nodes", null)).toBe("Capture nodes");
  });
  it("names and sorts the people the server offers", () => {
    expect(staffOptions(["b", "a", "z"], [{ id: "a", name: "Achieng" }, { id: "b", name: "Baraka" }])).toEqual([
      { id: "z", name: "A colleague" },
      { id: "a", name: "Achieng" },
      { id: "b", name: "Baraka" },
    ]);
  });
  it("toggles in pick order and drops people the DMA no longer covers", () => {
    expect(toggleId(toggleId([], "a"), "b")).toEqual(["a", "b"]);
    expect(toggleId(["a", "b"], "a")).toEqual(["b"]);
    expect(stillEligible(["a", "b", "c"], ["c", "a"])).toEqual(["a", "c"]);
  });
  it("counts parts: one per person, or one unassigned", () => {
    expect(bulkSummary(0)).toMatchObject({ parts: 1, jobs: 2 });
    expect(bulkSummary(0).text).toMatch(/unassigned/);
    expect(bulkSummary(3)).toMatchObject({ parts: 3, jobs: 4 });
    expect(bulkSummary(1).text).toMatch(/1 part,/);
  });
  it("offers only live DMAs inside the member's scope", () => {
    const areas = [
      { id: "a", level: "dma", archivedAt: null },
      { id: "b", level: "dma", archivedAt: null },
      { id: "c", level: "dma", archivedAt: new Date() },
      { id: "z", level: "zone", archivedAt: null },
    ];
    expect(dmasInScope(areas, { kind: "all" }).map((a) => a.id)).toEqual(["a", "b"]);
    expect(dmasInScope(areas, { kind: "limited", areaIds: ["b", "c", "z"] }).map((a) => a.id)).toEqual(["b"]);
  });
});
