import { WORK_ORDER_OUTCOMES } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { outcomeLabel } from "./work-outcome";

describe("outcomeLabel", () => {
  it("words a reading job's unread results without claiming a reading or a fault search (M-12)", () => {
    const labels = WORK_ORDER_OUTCOMES.map((o) => outcomeLabel(o, { captureOnlyWhenDone: true }));
    expect(labels).toEqual(["Done", "Partly done, no reading", "Not read"]);
  });

  it("keeps the usual words for every other kind, and for an unknown one", () => {
    for (const kind of [{ captureOnlyWhenDone: false }, null, undefined]) {
      expect(WORK_ORDER_OUTCOMES.map((o) => outcomeLabel(o, kind))).toEqual(["Done", "Partly done", "No fault found"]);
    }
  });
});
