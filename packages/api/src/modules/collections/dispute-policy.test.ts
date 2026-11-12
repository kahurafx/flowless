import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { computeRebate, disputesSchema, percentOf } from "./dispute-policy";

const policy = disputesSchema.parse({});
const capped = disputesSchema.parse({ rebate: { maxPercentBp: 5000, maxAmount: "20000" } });

describe("computeRebate", () => {
  it("rejected gives nothing and refuses a rebate", () => {
    expect(computeRebate({ outcome: "rejected", basis: 100_000n, policy })).toEqual({ ok: true, amount: 0n });
    expect(computeRebate({ outcome: "rejected", basis: 100_000n, request: { kind: "amount", amount: 1n }, policy }).ok).toBe(false);
  });
  it("upheld defaults to the whole basis", () => {
    expect(computeRebate({ outcome: "upheld", basis: 100_000n, policy })).toEqual({ ok: true, amount: 100_000n });
  });
  it("partly needs a stated rebate below the whole", () => {
    expect(computeRebate({ outcome: "partly", basis: 100_000n, policy }).ok).toBe(false);
    expect(computeRebate({ outcome: "partly", basis: 100_000n, request: { kind: "percent", bp: 2500 }, policy })).toEqual({ ok: true, amount: 25_000n });
    expect(computeRebate({ outcome: "partly", basis: 100_000n, request: { kind: "percent", bp: 10000 }, policy }).ok).toBe(false);
  });
  it("rounds half up once", () => {
    expect(percentOf(1001n, 5000)).toBe(501n);
    expect(percentOf(1n, 4999)).toBe(0n);
  });
  it("refuses a rebate over the basis or over a cap", () => {
    expect(computeRebate({ outcome: "upheld", basis: 1_000n, request: { kind: "amount", amount: 1_001n }, policy }).ok).toBe(false);
    expect(computeRebate({ outcome: "upheld", basis: 100_000n, request: { kind: "percent", bp: 6000 }, policy: capped }).ok).toBe(false);
    expect(computeRebate({ outcome: "upheld", basis: 100_000n, request: { kind: "amount", amount: 20_001n }, policy: disputesSchema.parse({ rebate: { maxAmount: "20000" } }) }).ok).toBe(false);
    expect(computeRebate({ outcome: "upheld", basis: 100_000n, request: { kind: "amount", amount: 20_000n }, policy: capped })).toEqual({ ok: true, amount: 20_000n });
  });
  it("never gives a rebate above the basis, whatever the request", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 10n ** 12n }), fc.integer({ min: 1, max: 10000 }), (basis, bp) => {
        const r = computeRebate({ outcome: "upheld", basis, request: { kind: "percent", bp }, policy });
        return !r.ok || (r.amount > 0n && r.amount <= basis);
      }),
    );
  });
});
