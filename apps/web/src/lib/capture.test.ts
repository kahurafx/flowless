import { describe, expect, it } from "vitest";
import { asksForCapture, captureProblem, captureValue, dialPhotoProblem, type CaptureSchema } from "./capture";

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

  it("refuses what is not a whole number, in words, before anything is sent", () => {
    for (const dial of ["abc", "12.5", "-5", "1e3", "1,482"]) {
      expect(captureProblem(BULK, { dial })).toBe("Dial: Enter the dial as whole digits, like 01482");
    }
    expect(captureProblem(BULK, { dial: "99999999999999999999" })).toBe("Dial: That number is too large");
    expect(captureProblem(BULK, { dial: " 01482 " })).toBeNull();
  });

  it("names a missing required field, a choice still to make and an id that is not one", () => {
    const schema: CaptureSchema = {
      properties: { method: { type: "string", enum: ["other"] }, workDone: { type: "string" }, storeId: { type: "string", format: "uuid", pattern: "^[0-9a-f-]{36}$" } },
      required: ["method", "workDone"],
    };
    expect(captureProblem(schema, {})).toBe("Choose: method");
    expect(captureProblem(schema, { method: "other", workDone: "  " })).toBe("Fill in: work done");
    expect(captureProblem(schema, { method: "other", workDone: "x", storeId: "Main store" })).toBe("Store id: enter the full id, or leave it empty");
    expect(captureProblem(schema, { method: "other", workDone: "x", storeId: "" })).toBeNull();
  });

  it("refuses a dial the job's meter cannot show, when the meter is known (M-12)", () => {
    const meter = { serial: "BULK-1", dialDigits: 5 };
    expect(captureProblem(BULK, { dial: "100000" }, meter)).toBe(
      "The dial of meter BULK-1 has 5 digits, so it cannot show 100000. Check the number and the meter's serial. If the meter has been changed, reload this page.",
    );
    expect(captureProblem(BULK, { dial: "099999" }, meter)).toBeNull();
    expect(captureProblem(BULK, { dial: "100000" }, null)).toBeNull();
    expect(captureProblem(BULK, { dial: "12.5" }, meter)).toBe("Dial: Enter the dial as whole digits, like 01482");
  });

  it("asks nothing of a reading job closed without the work done", () => {
    expect(asksForCapture({ captureOnlyWhenDone: true }, "done")).toBe(true);
    expect(asksForCapture({ captureOnlyWhenDone: true }, "partial")).toBe(false);
    expect(asksForCapture({ captureOnlyWhenDone: true }, "no_fault")).toBe(false);
    expect(asksForCapture({ captureOnlyWhenDone: false }, "partial")).toBe(true);
    expect(asksForCapture(null, "partial")).toBe(true);
  });
});

describe("a dial on a job needs a photo while the rule is on (M-04)", () => {
  const on = { kindKey: "bulk_reading", schema: BULK, value: { dial: "01482" }, photoRule: true, evidencePhotos: 0, photosOnJob: 0 };
  it("says to add one when a dial is entered and the job has none", () => {
    expect(dialPhotoProblem(on)).toContain("photo of the dial");
  });
  it("is satisfied by a photo already on the job", () => {
    expect(dialPhotoProblem({ ...on, photosOnJob: 1 })).toBeNull();
  });
  it("asks only for the kinds whose dial becomes a reading", () => {
    for (const kindKey of ["meter_installation", "meter_change", "disconnection"]) expect(dialPhotoProblem({ ...on, kindKey, evidencePhotos: 0 })).not.toBeNull();
    expect(dialPhotoProblem({ ...on, kindKey: "reconnection" })).toBeNull();
    expect(dialPhotoProblem({ ...on, kindKey: "dispute_inspection" })).toBeNull();
    expect(dialPhotoProblem({ ...on, kindKey: undefined })).toBeNull();
  });
  it("asks for nothing without a dial, with the rule off or unknown to the member, or for a kind with no capture", () => {
    expect(dialPhotoProblem({ ...on, value: { dial: " " } })).toBeNull();
    expect(dialPhotoProblem({ ...on, photoRule: false })).toBeNull();
    expect(dialPhotoProblem({ ...on, schema: null })).toBeNull();
    expect(dialPhotoProblem({ ...on, schema: { properties: { summary: { type: "string" } } }, value: { summary: "ok" } })).toBeNull();
  });
  it("does not ask twice where the kind's evidence already asks for photos", () => {
    expect(dialPhotoProblem({ ...on, evidencePhotos: 2, photosOnJob: 1 })).toBeNull();
    expect(dialPhotoProblem({ ...on, evidencePhotos: 1, photosOnJob: 1 })).toBeNull();
  });
});
