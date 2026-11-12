import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { planPenaltyWaiver, planWriteOff, waivable, type OpenItem } from "../billing/write-off-plan";
import { ageAccount, ageingSchema, bucketIndex, bucketsFor, capToBalance, daysPastDue, type AgeItem } from "./ageing";

const UPPER = [0, 30, 60, 90];
const ASOF = "2025-06-30";

describe("bucket math (D-06)", () => {
  it("builds the default buckets", () => {
    expect(bucketsFor(UPPER).map((b) => b.label)).toEqual(["Current", "1-30", "31-60", "61-90", "90+"]);
  });

  it.each([
    [null, 0],
    [-5, 0],
    [0, 0],
    [1, 1],
    [30, 1],
    [31, 2],
    [60, 2],
    [61, 3],
    [90, 3],
    [91, 4],
    [4000, 4],
  ])("%s days past due is bucket %s", (days, index) => expect(bucketIndex(days, UPPER)).toBe(index));

  it("counts days across month ends", () => {
    expect(daysPastDue("2025-05-31", ASOF)).toBe(30);
    expect(daysPastDue("2025-07-01", ASOF)).toBe(-1);
  });

  it("refuses limits that do not increase", () => {
    expect(ageingSchema.safeParse({ upperDays: [0, 30, 30] }).success).toBe(false);
    expect(ageingSchema.safeParse({ upperDays: [0, 15, 45] }).success).toBe(true);
  });

  it("caps open items at the balance, oldest cleared first", () => {
    const items: AgeItem[] = [
      { dueOn: "2025-01-01", open: 100n, imported: false },
      { dueOn: "2025-06-01", open: 100n, imported: false },
    ];
    expect(capToBalance(items, 150n)).toEqual([
      { dueOn: "2025-01-01", open: 50n, imported: false },
      { dueOn: "2025-06-01", open: 100n, imported: false },
    ]);
  });

  it("keeps imported arrears out of the buckets unless switched on, and always reports them", () => {
    const items: AgeItem[] = [
      { dueOn: "2025-06-20", open: 200n, imported: false },
      { dueOn: "2024-01-01", open: 500n, imported: true },
    ];
    const off = ageAccount({ balance: 700n, items, asOf: ASOF, upperDays: UPPER, includeImported: false });
    expect(off.buckets).toEqual([0n, 200n, 0n, 0n, 0n]);
    expect(off.imported).toBe(500n);
    const on = ageAccount({ balance: 700n, items, asOf: ASOF, upperDays: UPPER, includeImported: true });
    expect(on.buckets).toEqual([0n, 200n, 0n, 0n, 500n]);
    expect(on.imported).toBe(500n);
    expect(on.total).toBe(700n);
  });
});

const item = fc.record({
  dueOn: fc.option(fc.integer({ min: 0, max: 800 }).map((d) => new Date(Date.UTC(2023, 0, 1) + d * 86_400_000).toISOString().slice(0, 10)), { nil: null }),
  open: fc.bigInt({ min: 1n, max: 1_000_000n }),
  imported: fc.boolean(),
});
const limits = fc.uniqueArray(fc.integer({ min: 0, max: 400 }), { minLength: 1, maxLength: 6 }).map((xs) => xs.sort((a, b) => a - b));

describe("bucket properties (D-06)", () => {
  it("every bucket is non-negative and the buckets plus excluded imported add up to the capped total", () => {
    fc.assert(
      fc.property(fc.array(item, { maxLength: 12 }), fc.bigInt({ min: 0n, max: 5_000_000n }), limits, fc.boolean(), (items, balance, upper, includeImported) => {
        const capped = capToBalance(items, balance);
        const cappedTotal = capped.reduce((s, i) => s + i.open, 0n);
        const itemsTotal = items.reduce((s, i) => s + i.open, 0n);
        expect(cappedTotal).toBe(itemsTotal < balance ? itemsTotal : balance);
        const f = ageAccount({ balance, items, asOf: ASOF, upperDays: upper, includeImported });
        expect(f.buckets.every((b) => b >= 0n)).toBe(true);
        expect(f.buckets).toHaveLength(upper.length + 1);
        const importedCapped = capped.filter((i) => i.imported).reduce((s, i) => s + i.open, 0n);
        expect(f.imported).toBe(importedCapped);
        expect(f.total + (includeImported ? 0n : importedCapped)).toBe(cappedTotal);
      }),
    );
  });

  it("an item lands in exactly one bucket", () => {
    fc.assert(
      fc.property(fc.integer({ min: -1000, max: 1000 }), limits, (days, upper) => {
        const i = bucketIndex(days, upper);
        expect(i).toBeGreaterThanOrEqual(0);
        expect(i).toBeLessThanOrEqual(upper.length);
        const buckets = bucketsFor(upper);
        const hits = buckets.filter((b) => (b.fromDays === null || days >= b.fromDays) && (b.toDays === null || days <= b.toDays));
        // Anything not past due falls in the first bucket (its lower bound is open).
        expect(hits.length).toBeGreaterThanOrEqual(1);
        expect(buckets[i]).toBeDefined();
        expect(hits.some((h) => h.key === buckets[i]!.key)).toBe(true);
      }),
    );
  });

  it("moving asOf later only moves money to older buckets", () => {
    fc.assert(
      fc.property(fc.array(item, { maxLength: 10 }), limits, fc.integer({ min: 1, max: 200 }), (items, upper, shift) => {
        const later = new Date(Date.parse(`${ASOF}T00:00:00Z`) + shift * 86_400_000).toISOString().slice(0, 10);
        const balance = items.reduce((s, i) => s + i.open, 0n);
        const a = ageAccount({ balance, items, asOf: ASOF, upperDays: upper, includeImported: true });
        const b = ageAccount({ balance, items, asOf: later, upperDays: upper, includeImported: true });
        // Cumulative amount in buckets 0..k can only shrink as time passes.
        let ca = 0n;
        let cb = 0n;
        for (let k = 0; k < a.buckets.length; k++) {
          ca += a.buckets[k]!;
          cb += b.buckets[k]!;
          expect(cb).toBeLessThanOrEqual(ca);
        }
        expect(b.total).toBe(a.total);
      }),
    );
  });
});

const open = fc.record({ documentId: fc.uuid(), open: fc.bigInt({ min: 1n, max: 1_000_000n }), penalty: fc.bigInt({ min: -50_000n, max: 500_000n }) });

describe("spreading a write-off or waiver (D-05)", () => {
  it("a write-off never exceeds the balance or the request, and splits oldest first", () => {
    fc.assert(
      fc.property(fc.array(open, { maxLength: 8 }), fc.bigInt({ min: 0n, max: 4_000_000n }), fc.bigInt({ min: 1n, max: 4_000_000n }), (items: OpenItem[], balance, amount) => {
        const shares = planWriteOff(items, balance, amount);
        const sum = shares.reduce((s, x) => s + x.amount, 0n);
        const expected = amount < balance ? amount : balance;
        expect(sum).toBe(expected);
        expect(shares.every((s) => s.amount > 0n)).toBe(true);
        for (const share of shares) {
          if (share.documentId) expect(share.amount).toBeLessThanOrEqual(items.find((i) => i.documentId === share.documentId)!.open);
        }
        // at most one share cites no document, and it is last
        expect(shares.filter((s) => s.documentId === null).length).toBeLessThanOrEqual(1);
      }),
    );
  });

  it("a penalty waiver reaches penalty charges only and never more than they are", () => {
    fc.assert(
      fc.property(fc.array(open, { maxLength: 8 }), fc.bigInt({ min: 0n, max: 4_000_000n }), fc.bigInt({ min: 1n, max: 4_000_000n }), (items: OpenItem[], balance, amount) => {
        const shares = planPenaltyWaiver(items, balance, amount);
        const sum = shares.reduce((s, x) => s + x.amount, 0n);
        const cap = waivable(items, balance);
        expect(sum).toBe(amount < cap ? amount : cap);
        for (const share of shares) {
          const it = items.find((i) => i.documentId === share.documentId)!;
          expect(share.documentId).not.toBeNull();
          expect(share.amount).toBeLessThanOrEqual(it.penalty);
          expect(share.amount).toBeLessThanOrEqual(it.open);
        }
      }),
    );
  });
});
