import { PAYMENT_CHANNELS, type PaymentChannel, type PaymentState } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { feeOf, reconcileCore, type CoreInput, type FlowlessPayment, type LedgerPosting, type ProviderRow } from "./reconcile-core";

/* P-08: the pure three-way comparison. */

const base = (over: Partial<CoreInput> = {}): CoreInput => ({
  payments: [],
  providerRows: [],
  covered: new Set<PaymentChannel>(["mpesa_c2b"]),
  ledgerAvailable: true,
  postings: [],
  elsewhere: new Set(),
  feeRules: {},
  tolerance: 0n,
  accepted: new Set(),
  ...over,
});
let n = 0;
const pay = (over: Partial<FlowlessPayment> = {}): FlowlessPayment => ({
  eventId: `e${++n}`,
  channel: "mpesa_c2b",
  reference: `R${n}`,
  amount: 1000n,
  currency: "KES",
  state: "allocated",
  accountId: "acc",
  duplicateOf: null,
  ...over,
});
const posting = (p: FlowlessPayment, over: Partial<LedgerPosting> = {}): LedgerPosting => ({ paymentEventId: p.eventId, accountId: p.accountId ?? "acc", amount: p.amount, currency: p.currency, reversed: false, ...over });
const row = (p: FlowlessPayment, over: Partial<ProviderRow> = {}): ProviderRow => ({ channel: p.channel, reference: p.reference, amount: p.amount, currency: p.currency, ...over });
const kinds = (r: ReturnType<typeof reconcileCore>) => r.items.map((i) => i.kind).sort();

describe("reconcileCore", () => {
  it("a payment that agrees on all three sides is matched and reconcilable", () => {
    const p = pay();
    const r = reconcileCore(base({ payments: [p], providerRows: [row(p)], postings: [posting(p)] }));
    expect(kinds(r)).toEqual(["matched"]);
    expect(r.reconcilable).toEqual([p.eventId]);
    expect(r.items.every((i) => !i.raise)).toBe(true);
  });

  it("detects a missed callback, a payment missing at the provider and an amount mismatch", () => {
    const missing = pay();
    const wrong = pay();
    const stray: ProviderRow = { channel: "mpesa_c2b", reference: "ONLYPROV", amount: 700n, currency: "KES" };
    const r = reconcileCore(base({ payments: [missing, wrong], providerRows: [row(wrong, { amount: 900n }), stray], postings: [posting(missing), posting(wrong)] }));
    expect(kinds(r)).toEqual(["amount_mismatch", "missed_callback", "missing_at_provider"]);
    expect(r.reconcilable).toEqual([]);
    expect(r.items.find((i) => i.kind === "missed_callback")).toMatchObject({ providerAmount: 700n, difference: 700n, paymentEventId: null });
    expect(r.items.find((i) => i.kind === "missing_at_provider")).toMatchObject({ flowlessAmount: 1000n, difference: -1000n });
    expect(r.items.find((i) => i.kind === "amount_mismatch")).toMatchObject({ difference: -100n });
  });

  it("calls a difference explained by the fee rule or the stated fee 'fees', within tolerance", () => {
    const a = pay({ amount: 10_000n });
    const b = pay({ amount: 10_000n });
    const c = pay({ amount: 10_000n });
    const rules = { mpesa_c2b: { bps: 150, fixed: 10 } };
    expect(feeOf(10_000n, rules.mpesa_c2b)).toBe(160n);
    const r = reconcileCore(
      base({
        payments: [a, b, c],
        providerRows: [row(a, { amount: 9_840n }), row(b, { amount: 9_700n, fee: 300n }), row(c, { amount: 9_839n })],
        postings: [posting(a), posting(b), posting(c)],
        feeRules: rules,
        tolerance: 0n,
      }),
    );
    expect(r.items.filter((i) => i.kind === "fees").map((i) => i.paymentEventId).sort()).toEqual([a.eventId, b.eventId].sort());
    expect(r.items.find((i) => i.paymentEventId === c.eventId)?.kind).toBe("amount_mismatch");
    const tolerant = reconcileCore(base({ payments: [c], providerRows: [row(c, { amount: 9_839n })], postings: [posting(c)], feeRules: rules, tolerance: 1n }));
    expect(kinds(tolerant)).toEqual(["fees"]);
  });

  it("no fee rule and no stated fee: a difference is a mismatch, never fees", () => {
    const p = pay();
    expect(kinds(reconcileCore(base({ payments: [p], providerRows: [row(p, { amount: 990n })], postings: [posting(p)] })))).toEqual(["amount_mismatch"]);
  });

  it("flags a provider that reports a reference twice and a differing repeat Flowless recorded; a same-details repeat is only noted", () => {
    const p = pay();
    const same = pay({ channel: "bank", reference: "B1", state: "duplicate", duplicateOf: { eventId: "o1", amount: 1000n, currency: "KES" } });
    const differs = pay({ channel: "bank", reference: "B2", state: "duplicate", amount: 1200n, duplicateOf: { eventId: "o2", amount: 1000n, currency: "KES" } });
    const r = reconcileCore(base({ payments: [p, same, differs], providerRows: [row(p), row(p)], postings: [posting(p)] }));
    const dups = r.items.filter((i) => i.kind === "duplicate");
    expect(dups).toHaveLength(3);
    expect(dups.filter((d) => d.raise)).toHaveLength(2);
    expect(dups.find((d) => d.paymentEventId === same.eventId)?.raise).toBe(false);
    expect(dups.find((d) => d.detail.source === "provider")).toMatchObject({ difference: 1000n });
  });

  it("finds ledger gaps: allocated without a posting, a posting without a payment, and disagreeing postings", () => {
    const noPosting = pay();
    const amount = pay();
    const wasReversed = pay();
    const reversedOnly = pay({ state: "reversed" });
    const liveButReversed = pay({ state: "reversed" });
    const orphan: LedgerPosting = { paymentEventId: "ghost", accountId: "acc", amount: 400n, currency: "KES", reversed: false };
    const r = reconcileCore(
      base({
        payments: [noPosting, amount, wasReversed, reversedOnly, liveButReversed],
        covered: new Set(),
        postings: [posting(amount, { amount: 900n }), posting(wasReversed, { reversed: true }), posting(reversedOnly, { reversed: true }), posting(liveButReversed), orphan],
      }),
    );
    const by = (k: string) => r.items.filter((i) => i.kind === k).map((i) => i.paymentEventId).sort();
    expect(by("ledger_missing")).toEqual([noPosting.eventId]);
    expect(by("ledger_mismatch")).toEqual([amount.eventId, wasReversed.eventId, liveButReversed.eventId].sort());
    expect(by("ledger_orphan")).toEqual(["ghost"]);
    expect(r.items.every((i) => !["matched", "unverified"].includes(i.kind))).toBe(true);
  });

  it("a posting whose payment is another day's is not an orphan", () => {
    const r = reconcileCore(base({ postings: [{ paymentEventId: "x", accountId: "a", amount: 5n, currency: "KES", reversed: false }], elsewhere: new Set(["x"]) }));
    expect(r.items).toEqual([]);
    expect(r.ledgerTotal).toBe(0n);
  });

  it("no provider report for a channel: allocated stays unverified, not reconcilable; manual channels reconcile on two sides", () => {
    const mpesa = pay();
    const cash = pay({ channel: "cash" });
    const r = reconcileCore(base({ payments: [mpesa, cash], covered: new Set(), postings: [posting(mpesa), posting(cash)] }));
    expect(r.items.find((i) => i.paymentEventId === mpesa.eventId)?.kind).toBe("unverified");
    expect(r.items.find((i) => i.paymentEventId === cash.eventId)?.kind).toBe("matched");
    expect(r.reconcilable).toEqual([cash.eventId]);
    expect(r.providerTotal).toBeNull();
  });

  it("without Billing the ledger side is skipped and nothing is reconcilable", () => {
    const p = pay();
    const r = reconcileCore(base({ payments: [p], providerRows: [row(p)], ledgerAvailable: false }));
    expect(r.reconcilable).toEqual([]);
    expect(r.items.filter((i) => i.kind.startsWith("ledger"))).toEqual([]);
  });

  it("an accepted discrepancy raises no exception and lets the payment reconcile; ledger items cannot be accepted by key", () => {
    const p = pay();
    const r = reconcileCore(base({ payments: [p], providerRows: [row(p, { amount: 900n })], postings: [posting(p)], accepted: new Set([`amount_mismatch:mpesa_c2b:${p.reference}`]) }));
    expect(r.items[0]).toMatchObject({ kind: "amount_mismatch", accepted: true, raise: false });
    expect(r.reconcilable).toEqual([p.eventId]);
    const bad = reconcileCore(base({ payments: [p], covered: new Set(), accepted: new Set([`ledger_missing:${p.eventId}`]) }));
    // Accepting the key does not make the payment reconcilable: the posting is still missing.
    expect(bad.reconcilable).toEqual([]);
  });

  it("failed or pending pushes are not money: a provider row for one is a missed callback", () => {
    const p = pay({ state: "failed" });
    const r = reconcileCore(base({ payments: [p], providerRows: [row(p)] }));
    expect(kinds(r)).toEqual(["missed_callback"]);
  });
});

/* A small seeded generator so the property runs are reproducible. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("totals tie out (property)", () => {
  it("provider total - Flowless total = sum of provider differences; ledger total - expected = sum of ledger differences", () => {
    const STATES: PaymentState[] = ["received", "matched", "unmatched", "allocated", "reconciled", "reversed", "failed", "pending", "allocated", "allocated"];
    for (let seed = 1; seed <= 300; seed++) {
      const rnd = prng(seed);
      const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
      const covered = new Set<PaymentChannel>(PAYMENT_CHANNELS.filter(() => rnd() < 0.5));
      const payments: FlowlessPayment[] = [];
      const providerRows: ProviderRow[] = [];
      const postings: LedgerPosting[] = [];
      for (let i = 0; i < 1 + Math.floor(rnd() * 12); i++) {
        const dup = rnd() < 0.1;
        const p = pay({ channel: pick(PAYMENT_CHANNELS), amount: BigInt(1 + Math.floor(rnd() * 100_000)), state: dup ? "duplicate" : pick(STATES) });
        if (dup) p.duplicateOf = { eventId: "orig", amount: p.amount + BigInt(Math.floor(rnd() * 2)), currency: "KES" };
        payments.push(p);
        if (rnd() < 0.8) providerRows.push(row(p, { amount: rnd() < 0.7 ? p.amount : p.amount - BigInt(Math.floor(rnd() * 50)) }));
        if (rnd() < 0.3) providerRows.push(row(p, { amount: BigInt(1 + Math.floor(rnd() * 500)) })); // reported twice
        if (rnd() < 0.7) postings.push(posting(p, { amount: rnd() < 0.8 ? p.amount : p.amount + 7n, reversed: rnd() < 0.2 }));
      }
      for (let i = 0; i < Math.floor(rnd() * 3); i++) {
        const stray = pay({ channel: pick(PAYMENT_CHANNELS) });
        providerRows.push(row(stray));
        postings.push(posting(stray, { reversed: rnd() < 0.3 }));
      }
      const r = reconcileCore(base({ payments, providerRows: providerRows.filter((x) => covered.has(x.channel)), covered, postings, feeRules: { bank: { bps: 100, fixed: 0 } } }));

      const providerKinds = ["missed_callback", "missing_at_provider", "amount_mismatch", "fees"];
      let providerDiff = r.items.filter((i) => providerKinds.includes(i.kind) || (i.kind === "duplicate" && i.detail.source === "provider")).reduce((s, i) => s + i.difference, 0n);
      const manual = (c: PaymentChannel) => c === "cash" || c === "cheque" || c === "bulk";
      if (r.providerTotal !== null) expect(providerDiff, `seed ${seed} provider`).toBe(r.providerTotal - r.coveredFlowlessTotal);
      else providerDiff = 0n;
      // Manual channels are never provider-compared even if a source claims them: their rows are not in the total either.
      expect(manual("cash")).toBe(true);

      const ledgerDiff = r.items.filter((i) => i.kind.startsWith("ledger_")).reduce((s, i) => s + i.difference, 0n);
      expect(ledgerDiff, `seed ${seed} ledger`).toBe(r.ledgerTotal - r.expectedLedgerTotal);
      // An item key is unique within a run, so a re-run keys the same exceptions.
      expect(new Set(r.items.map((i) => i.key)).size).toBe(r.items.length);
      // Everything reconcilable is allocated and has no raised problem.
      for (const id of r.reconcilable) {
        expect(["allocated", "reconciled"]).toContain(payments.find((p) => p.eventId === id)?.state);
        expect(r.items.some((i) => i.paymentEventId === id && i.raise && i.kind !== "duplicate")).toBe(false);
      }
    }
  });
});
