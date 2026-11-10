import { describe, expect, it } from "vitest";
import { explicitAllocation, planAllocation, type OpenItem } from "./allocation";

const items: OpenItem[] = [
  { documentId: "b", issuedOn: "2025-02-01", open: 500n },
  { documentId: "a", issuedOn: "2025-01-01", open: 300n },
  { documentId: "c", issuedOn: "2025-03-01", open: 0n },
];

describe("planAllocation (P-04)", () => {
  it("settles the oldest invoice first, then the next", () => {
    expect(planAllocation({ amount: 400n, items, arrears: 0n, order: "oldest_first" })).toEqual([
      { kind: "invoice", documentId: "a", amount: 300n },
      { kind: "invoice", documentId: "b", amount: 100n },
    ]);
  });
  it("can settle the newest first", () => {
    expect(planAllocation({ amount: 100n, items, arrears: 0n, order: "newest_first" })).toEqual([{ kind: "invoice", documentId: "b", amount: 100n }]);
  });
  it("then arrears, then holds the remainder as credit", () => {
    const plan = planAllocation({ amount: 1000n, items, arrears: 150n, order: "oldest_first" });
    expect(plan.map((p) => [p.kind, p.amount])).toEqual([["invoice", 300n], ["invoice", 500n], ["arrears", 150n], ["credit", 50n]]);
    expect(plan.reduce((s, p) => s + p.amount, 0n)).toBe(1000n);
  });
  it("is all credit with nothing open", () => {
    expect(planAllocation({ amount: 70n, items: [], arrears: 0n, order: "oldest_first" })).toEqual([{ kind: "credit", documentId: null, amount: 70n }]);
  });
  it("rejects a non-positive amount", () => {
    expect(() => planAllocation({ amount: 0n, items, arrears: 0n, order: "oldest_first" })).toThrow();
  });
});

describe("explicitAllocation", () => {
  it("applies the list and holds the remainder as credit", () => {
    expect(explicitAllocation({ amount: 500n, items, explicit: [{ documentId: "b", amount: 200n }] })).toEqual([
      { kind: "invoice", documentId: "b", amount: 200n },
      { kind: "credit", documentId: null, amount: 300n },
    ]);
  });
  it("refuses more than is open, more than paid, and duplicates", () => {
    expect(() => explicitAllocation({ amount: 900n, items, explicit: [{ documentId: "a", amount: 301n }] })).toThrow(/only 300/);
    expect(() => explicitAllocation({ amount: 100n, items, explicit: [{ documentId: "a", amount: 200n }] })).toThrow(/exceeds/);
    expect(() => explicitAllocation({ amount: 900n, items, explicit: [{ documentId: "a", amount: 1n }, { documentId: "a", amount: 1n }] })).toThrow(/twice/);
  });
});
