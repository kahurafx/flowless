import { describe, expect, it } from "vitest";
import { decideFinalBill, finalBillSchema } from "./final-timing";

describe("decideFinalBill (B-12)", () => {
  const table: [string, "immediate" | "review", boolean, unknown][] = [
    ["immediate with a dial bills at once", "immediate", true, { mode: "atomic" }],
    ["immediate without a dial waits", "immediate", false, { mode: "pending", reason: "no_dial" }],
    ["review with a dial waits for review", "review", true, { mode: "pending", reason: "review_mode" }],
    ["review without a dial waits for review", "review", false, { mode: "pending", reason: "review_mode" }],
  ];
  it.each(table)("%s", (_name, timing, hasDial, expected) => {
    expect(decideFinalBill({ timing, hasDial })).toEqual(expected);
  });

  it("defaults to immediate and refuses another value", () => {
    expect(finalBillSchema.parse({})).toEqual({ timing: "immediate", turnOffFeeChargeItemCode: null });
    expect(finalBillSchema.safeParse({ timing: "later" }).success).toBe(false);
  });
});
