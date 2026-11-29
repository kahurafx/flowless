import { describe, expect, it } from "vitest";
import { asksForCapture, captureValue, type CaptureSchema } from "./capture";

// What `workOrders.kinds` returns for `bulk_reading` (packages/api/src/modules/work-orders/kinds.ts).
const BULK: CaptureSchema = {
  properties: { dial: { type: "integer" }, rollover: { type: "boolean" }, notes: { type: "string", maxLength: 1000 } },
  required: ["dial"],
};

describe("completion data (W-03)", () => {
  it("sends the dial as a number and a ticked rollover as true", () => {
    expect(captureValue(BULK, { dial: " 1500 ", rollover: "true", notes: "Chamber dry" })).toEqual({ dial: 1500, rollover: true, notes: "Chamber dry" });
    expect(captureValue(BULK, { dial: "0", rollover: "" })).toEqual({ dial: 0 });
  });

  it("never reads an empty dial as zero", () => {
    expect(captureValue(BULK, { dial: "" })).toEqual({});
  });

  it("keeps an empty required text, and a required box left unticked is false", () => {
    expect(captureValue({ properties: { serial: { type: "string" }, ok: { type: "boolean" } }, required: ["serial", "ok"] }, {})).toEqual({ serial: "", ok: false });
  });

  it("asks nothing of a reading job closed without the work done", () => {
    expect(asksForCapture({ captureOnlyWhenDone: true }, "done")).toBe(true);
    expect(asksForCapture({ captureOnlyWhenDone: true }, "partial")).toBe(false);
    expect(asksForCapture({ captureOnlyWhenDone: true }, "no_fault")).toBe(false);
    expect(asksForCapture({ captureOnlyWhenDone: false }, "partial")).toBe(true);
    expect(asksForCapture(null, "partial")).toBe(true);
  });
});
