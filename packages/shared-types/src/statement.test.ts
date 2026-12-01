import { describe, expect, it } from "vitest";
import { collapsePairs, pairMarks, pairMarksIn, statementLineType, type PairableRow } from "./statement";

const row = (key: string, amount: bigint, linkedTo: string | null = null): PairableRow => ({ key, amount, linkedTo });

describe("statementLineType (B-17)", () => {
  it.each([
    [{ entryType: "charge", documentKind: "invoice" }, "invoice"],
    [{ entryType: "charge", documentKind: "credit_note" }, "credit_note"],
    [{ entryType: "adjustment", documentKind: "debit_note" }, "debit_note"],
    [{ entryType: "charge", documentKind: "credit_note", correction: true }, "correction"],
    [{ entryType: "adjustment", documentKind: "debit_note", correction: true }, "correction"],
    [{ entryType: "reversal", documentKind: "reversal" }, "reversal"],
    [{ entryType: "reversal", documentKind: null }, "reversal"],
    [{ entryType: "payment", documentKind: null }, "payment"],
    [{ entryType: "transfer", documentKind: null }, "transfer"],
    [{ entryType: "write_off", documentKind: null }, "adjustment"],
    [{ entryType: "credit", documentKind: null }, "adjustment"],
    [{ entryType: "deposit", documentKind: null }, "invoice"],
  ] as const)("%j is %s", (input, expected) => {
    expect(statementLineType(input)).toBe(expected);
  });
});

/** The rows a customer sees when only `shown` of the history is in the window. */
const collapsed = (history: PairableRow[], shown: PairableRow[] = history) => {
  const marks = pairMarksIn(history, new Set(shown.map((r) => r.key)));
  return collapsePairs(shown.map((r) => ({ ...r, pair: marks.get(r.key) ?? null })));
};

describe("collapsePairs (B-17)", () => {
  it("collapses an invoice with its reversal and keeps the replacement", () => {
    const rows = [row("inv", 1000n), row("rev", -1000n, "inv"), row("new", 900n), row("pay", -900n)];
    expect(collapsed(rows).map((r) => r.key)).toEqual(["new", "pay"]);
    expect(pairMarks(rows).get("rev")).toEqual({ pairId: "inv", role: "offset", settled: true });
    expect(pairMarks(rows).get("inv")).toEqual({ pairId: "inv", role: "original", settled: true });
  });

  it("collapses an invoice with a full credit note but not with a partial one", () => {
    expect(collapsed([row("inv", 500n), row("cn", -500n, "inv")])).toEqual([]);
    const partial = [row("inv", 500n), row("cn", -200n, "inv")];
    expect(collapsed(partial).map((r) => r.key)).toEqual(["inv", "cn"]);
    expect(pairMarks(partial).get("cn")?.settled).toBe(false);
  });

  it("collapses one original with several offsets only when all together net to zero", () => {
    expect(collapsed([row("inv", 500n), row("a", -200n, "inv"), row("b", -300n, "inv")])).toEqual([]);
  });

  it("ignores links to unknown rows and self links, and never changes the sum of what remains", () => {
    const rows = [row("rev", -1000n, "gone"), row("x", 5n, "x"), row("inv", 70n), row("rv", -70n, "inv")];
    const kept = collapsed(rows);
    expect(kept.map((r) => r.key)).toEqual(["rev", "x"]);
    expect(kept.reduce((s, r) => s + r.amount, 0n)).toBe(rows.reduce((s, r) => s + r.amount, 0n));
  });

  it("keeps every row of a pair that a window splits", () => {
    const inv = row("inv", 500n);
    const rev = row("rev", -500n, "inv");
    expect(collapsed([inv, rev], [rev]).map((r) => r.key)).toEqual(["rev"]);
    expect(collapsed([inv, rev], [inv]).map((r) => r.key)).toEqual(["inv"]);
    expect(pairMarksIn([inv, rev], new Set(["rev"])).get("rev")).toEqual({ pairId: "inv", role: "offset", settled: false });
  });

  it("does not collapse the shown part of a group that only looks like zero", () => {
    // 500 - 500 + 100 is not zero: without the later 100 the first two must still show.
    const history = [row("inv", 500n), row("cn", -500n, "inv"), row("dn", 100n, "inv")];
    expect(collapsed(history, history.slice(0, 2)).map((r) => r.key)).toEqual(["inv", "cn"]);
    // And a settled group with one row outside the window stays visible too.
    const settled = [row("inv", 500n), row("a", -200n, "inv"), row("b", -300n, "inv")];
    expect(collapsed(settled, settled.slice(0, 2)).map((r) => r.key)).toEqual(["inv", "a"]);
  });
});
