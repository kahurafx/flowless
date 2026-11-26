import { describe, expect, it } from "vitest";
import { canRaiseMeterCheck, meterCheckJobHref, meterCheckText } from "./meter-check";

describe("meter check job (M-10, W-01)", () => {
  it("is offered only with Work Orders licensed and work_orders:assign", () => {
    expect(canRaiseMeterCheck(["metering", "work-orders"], ["work_orders:assign"])).toBe(true);
    expect(canRaiseMeterCheck(["metering", "gis"], ["work_orders:assign"])).toBe(false);
    expect(canRaiseMeterCheck(["metering"], ["work_orders:assign"])).toBe(false);
    expect(canRaiseMeterCheck(["metering", "work-orders"], ["work_orders:execute", "work_orders:read"])).toBe(false);
  });

  it("links only the zero-consumption exception, not others about a meter", () => {
    expect(meterCheckJobHref({ id: "e1", subjectRef: "m1", dedupeKey: "zero:m1" })).toBe("/work-orders/new?kind=inspection_general&meter=m1&exception=e1");
    expect(meterCheckJobHref({ id: "e1", subjectRef: "m1", dedupeKey: "handover:h1" })).toBeNull();
    expect(meterCheckJobHref({ id: "e1", subjectRef: "m1", dedupeKey: null })).toBeNull();
  });

  it("fills in what is known and leaves out the rest", () => {
    const full = meterCheckText({ exceptionId: "e1", serial: "SN-1", accountNumber: "1031-6", address: "Plot 1" });
    expect(full.title).toBe("Meter check: SN-1 (zero consumption)");
    expect(full.description).toContain("Meter: SN-1\nAccount: 1031-6\nAddress: Plot 1\nRaised from reading exception e1");
    const bare = meterCheckText({ exceptionId: "e1", serial: null, accountNumber: null, address: null });
    expect(bare.title).toBe("Meter check: zero consumption");
    expect(bare.description).not.toMatch(/Meter:|Account:|Address:/);
  });
});
