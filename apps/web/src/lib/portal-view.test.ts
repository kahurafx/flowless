import { COMPLAINT_STATUSES } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import {
  COMPLAINT_MOVES,
  COMPLAINT_STATUS_LABELS,
  COMPLAINT_STATUS_TONES,
  acceptConsequence,
  brandingFromForm,
  brandingToForm,
  categoriesFromForm,
  categoriesToForm,
  complaintMoveRules,
  contrastChecks,
  contrastRatio,
  inAgeFilter,
  keyFromLabel,
  moveItem,
  moveToPosition,
  sameOrder,
  walkingOrder,
} from "./portal-view";

const form = { displayName: "Maji Safi", logoUrl: "", primaryColor: "#0a6ebd", accentColor: "", supportPhone: "", supportEmail: "", termsText: "" };

describe("branding form", () => {
  it("round-trips and trims empty fields to null", () => {
    const r = brandingFromForm(form);
    expect(r).toEqual({ ok: true, value: { displayName: "Maji Safi", logoUrl: null, primaryColor: "#0a6ebd", accentColor: null, supportPhone: null, supportEmail: null, termsText: null } });
    if (r.ok) expect(brandingFromForm(brandingToForm(r.value))).toEqual(r);
  });
  it("finds the problems the API would", () => {
    const r = brandingFromForm({ ...form, displayName: " ", logoUrl: "http://x/l.png", primaryColor: "blue", supportEmail: "nope" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems).toHaveLength(4);
  });
});

describe("contrast", () => {
  it("matches the WCAG extremes", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 0);
    expect(contrastRatio("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
  });
  it("warns on a pale colour and passes a dark one; skips unfinished input", () => {
    const checks = contrastChecks({ primaryColor: "#0a3d62", accentColor: "#ffe08a" });
    expect(checks.map((c) => c.ok)).toEqual([true, false]);
    expect(contrastChecks({ primaryColor: "#0a3", accentColor: "" })).toEqual([]);
  });
});

describe("complaints", () => {
  it("has a label and tone for every status and the moves never lead to itself", () => {
    for (const s of COMPLAINT_STATUSES) {
      expect(COMPLAINT_STATUS_LABELS[s]).toBeTruthy();
      expect(COMPLAINT_STATUS_TONES[s]).toBeTruthy();
      expect(COMPLAINT_MOVES[s]).not.toContain(s);
    }
    expect(COMPLAINT_MOVES.closed).toEqual([]);
  });
  it("resolving needs words", () => {
    expect(complaintMoveRules("resolved").needsText).toBe(true);
    expect(complaintMoveRules("closed").needsText).toBe(false);
  });
  it("categories: derive keys, refuse duplicates and empties", () => {
    expect(keyFromLabel("Water  Supply!")).toBe("water_supply");
    expect(categoriesFromForm([{ key: "", label: "Water supply" }, { key: "leak", label: "Leak" }])).toEqual({ ok: true, value: [{ key: "water_supply", label: "Water supply" }, { key: "leak", label: "Leak" }] });
    expect(categoriesFromForm([{ key: "a", label: "A" }, { key: "a", label: "B" }]).ok).toBe(false);
    expect(categoriesFromForm([]).ok).toBe(false);
    expect(categoriesFromForm([{ key: "Bad Key", label: "X" }]).ok).toBe(false);
    expect(categoriesToForm({ categories: [{ key: "x", label: "X" }] })).toEqual([{ key: "x", label: "X" }]);
  });
});

describe("disagreements", () => {
  it("filters by age", () => {
    expect(inAgeFilter(1, "fresh")).toBe(true);
    expect(inAgeFilter(5, "week")).toBe(true);
    expect(inAgeFilter(8, "week")).toBe(false);
    expect(inAgeFilter(8, "old")).toBe(true);
    expect(inAgeFilter(99, undefined)).toBe(true);
  });
  it("explains the consequence of accepting", () => {
    expect(acceptConsequence(true, "INV-1")).toContain("correction");
    expect(acceptConsequence(false, null)).toContain("not billed");
  });
});

describe("walking order", () => {
  it("moves and clamps", () => {
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b", "c"], 0, 9)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b"], 5, 0)).toEqual(["a", "b"]);
  });
  it("takes a typed position or refuses it", () => {
    expect(moveToPosition(["a", "b", "c"], 0, "3")).toEqual(["b", "c", "a"]);
    expect(moveToPosition(["a", "b", "c"], 0, "0")).toBeNull();
    expect(moveToPosition(["a", "b", "c"], 0, "x")).toBeNull();
    expect(moveToPosition(["a", "b", "c"], 0, "4")).toBeNull();
  });
  it("sorts sequenced first, unsequenced after in given order", () => {
    const pts = [{ id: "u1", routeSequence: null }, { id: "b", routeSequence: 2 }, { id: "a", routeSequence: 1 }, { id: "u2", routeSequence: null }];
    expect(walkingOrder(pts).map((p) => p.id)).toEqual(["a", "b", "u1", "u2"]);
    expect(sameOrder(["a"], ["a"])).toBe(true);
    expect(sameOrder(["a"], ["b"])).toBe(false);
  });
});
