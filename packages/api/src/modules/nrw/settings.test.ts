import { describe, expect, it } from "vitest";
import { nrwAssumedConsumptionSetting, nrwCoverageSetting, nrwLossAssumptionsSetting, nrwWindowsSetting } from "./settings";

describe("NRW settings (R-01, R-02)", () => {
  it("defaults parse to themselves and encode the owner's defaults", () => {
    for (const s of [nrwAssumedConsumptionSetting, nrwCoverageSetting, nrwLossAssumptionsSetting, nrwWindowsSetting]) {
      expect(s.schema.parse({})).toEqual(s.default);
    }
    expect(nrwCoverageSetting.default.minimumShare).toBe(0.8);
    expect(nrwAssumedConsumptionSetting.default.unitsPerMonth).toEqual({});
    expect(nrwLossAssumptionsSetting.default).toEqual({ meterUnderRegistrationPercent: null, dataHandlingErrorPercent: null });
    expect(nrwWindowsSetting.default.defaultDays).toBeNull();
  });

  it("tells not set (null) from an explicit zero, and still reads a stored 0", () => {
    expect(nrwLossAssumptionsSetting.schema.parse({ meterUnderRegistrationPercent: 0 }).meterUnderRegistrationPercent).toBe(0);
    expect(nrwLossAssumptionsSetting.schema.parse({ meterUnderRegistrationPercent: null }).meterUnderRegistrationPercent).toBeNull();
    expect(nrwLossAssumptionsSetting.schema.parse({ dataHandlingErrorPercent: 0 }).dataHandlingErrorPercent).toBe(0);
  });

  it("rejects out-of-range values", () => {
    expect(nrwCoverageSetting.schema.safeParse({ minimumShare: 1.2 }).success).toBe(false);
    expect(nrwAssumedConsumptionSetting.schema.safeParse({ unitsPerMonth: { DOM: -1 } }).success).toBe(false);
    expect(nrwAssumedConsumptionSetting.schema.safeParse({ unitsPerMonth: { DOM: 12 } }).success).toBe(true);
    expect(nrwLossAssumptionsSetting.schema.safeParse({ meterUnderRegistrationPercent: 101 }).success).toBe(false);
    expect(nrwWindowsSetting.schema.safeParse({ defaultDays: 0 }).success).toBe(false);
  });
});
