import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "./i18n";
import { BILL_STATUS, COMPLAINT_STATUS, PAYMENT_STATUS, READING_STATUS, dateParam, intParam, uuidParam } from "./view";

describe("status tables", () => {
  it("point at real dictionary keys", () => {
    for (const table of [BILL_STATUS, PAYMENT_STATUS, READING_STATUS, COMPLAINT_STATUS]) for (const { key } of Object.values(table)) expect(DICTIONARIES.en[key]).toBeTruthy();
  });
  it("never name a reading outcome the customer must not see", () => {
    expect(Object.keys(READING_STATUS)).toEqual(["received", "under_review", "accepted", "reviewed"]);
    for (const text of Object.values(DICTIONARIES.en).concat(Object.values(DICTIONARIES.sw))) expect(text.toLowerCase()).not.toContain("discarded");
  });
});

describe("query parameters", () => {
  it("accepts only well-formed values", () => {
    expect(uuidParam("d6f1c2a0-1b2c-4d3e-8f90-123456789abc")).toBeDefined();
    expect(uuidParam("not-a-uuid")).toBeUndefined();
    expect(uuidParam(["a", "b"])).toBeUndefined();
    expect(dateParam("2026-02-30")).toBeUndefined();
    expect(dateParam("2026-02-27")).toBe("2026-02-27");
    expect(intParam("25", 0)).toBe(25);
    expect(intParam("-1", 0)).toBe(0);
    expect(intParam("1e9", 0)).toBe(0);
  });
});
