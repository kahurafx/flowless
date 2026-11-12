import { describe, expect, it } from "vitest";
import { type Book, post, StockError } from "./ledger";
import { formatQuantity, parseQuantity, roundDiv, valueOf } from "./quantity";
import { HELD_STATUSES, nextSerialStatus, normalizeSerial, SERIAL_MOVES } from "./serial-machine";
import { SERIAL_EVENT_KINDS, SERIAL_STATUSES } from "@flowless/shared-types";

describe("quantity", () => {
  it("parses and prints decimals without floats", () => {
    expect(parseQuantity("10.5")).toBe(10_500n);
    expect(parseQuantity("0.001")).toBe(1n);
    expect(parseQuantity("-1.250")).toBe(-1_250n);
    expect(formatQuantity(10_500n)).toBe("10.500");
    expect(formatQuantity(-1n)).toBe("-0.001");
    expect(formatQuantity(parseQuantity("123456789.123"))).toBe("123456789.123");
  });
  it("refuses more than three places and non-numbers", () => {
    for (const bad of ["0.0001", "1e3", "", "abc", "1,5", "1.", ".5"]) expect(() => parseQuantity(bad)).toThrow();
  });
  it("rounds half up, once", () => {
    expect(roundDiv(5n, 2n)).toBe(3n);
    expect(roundDiv(4n, 3n)).toBe(1n);
    expect(roundDiv(0n, 7n)).toBe(0n);
    expect(valueOf(parseQuantity("0.5"), 1_001n)).toBe(501n); // 500.5
    expect(valueOf(parseQuantity("10"), 1_234n)).toBe(12_340n);
  });
});

const S = "store";
const H1 = "holder-1";
const H2 = "holder-2";

describe("stock ledger", () => {
  const receive = (b: Book, qty: string, cost: bigint, to = S) => post(b, { kind: "receipt", quantity: parseQuantity(qty), unitCost: cost, to });

  it("values a receipt, a partial issue and the whole at the weighted average", () => {
    let { book } = receive(new Map(), "10", 1_000n);
    const lineValue = book.get(S)!.value;
    expect(lineValue).toBe(10_000n);
    ({ book } = receive(book, "10", 2_000n)); // 20 units, 30,000: average 1,500
    const issued = post(book, { kind: "issue", quantity: parseQuantity("5"), from: S, to: H1 });
    expect(issued.lineValue).toBe(7_500n);
    expect(issued.book.get(H1)).toEqual({ quantity: 5_000n, value: 7_500n });
    expect(issued.book.get(S)).toEqual({ quantity: 15_000n, value: 22_500n });
  });

  it("lets several holders share one stock and draw it down", () => {
    let { book } = receive(new Map(), "1", 10_000n); // one drum
    book = post(book, { kind: "issue", quantity: parseQuantity("0.600"), from: S, to: H1 }).book;
    book = post(book, { kind: "issue", quantity: parseQuantity("0.400"), from: S, to: H2 }).book;
    book = post(book, { kind: "consumption", quantity: parseQuantity("0.250"), from: H1 }).book;
    book = post(book, { kind: "consumption", quantity: parseQuantity("0.400"), from: H2 }).book; // H2 uses its whole share
    expect(book.get(H2)).toEqual({ quantity: 0n, value: 0n });
    expect(book.get(H1)!.quantity).toBe(350n);
    // H1 cannot use more than it holds, even though the store once had more.
    expect(() => post(book, { kind: "consumption", quantity: parseQuantity("0.351"), from: H1 })).toThrow(StockError);
    // And H2 cannot draw on H1's share.
    expect(() => post(book, { kind: "consumption", quantity: parseQuantity("0.001"), from: H2 })).toThrow(StockError);
  });

  it("refuses to take more than a store holds", () => {
    const { book } = receive(new Map(), "2", 100n);
    expect(() => post(book, { kind: "issue", quantity: parseQuantity("2.001"), from: S, to: H1 })).toThrow(/Not enough stock/);
  });

  it("an adjustment that adds takes the average when no cost is given, and needs a cost for an empty place", () => {
    const { book } = receive(new Map(), "4", 250n);
    const gain = post(book, { kind: "adjustment", quantity: parseQuantity("2"), to: S });
    expect(gain.lineValue).toBe(500n);
    expect(() => post(new Map(), { kind: "adjustment", quantity: 1_000n, to: S })).toThrow(/unit cost/);
  });

  it("a reversal moves back what the original moved, never more than the source holds", () => {
    const { book, lineValue } = receive(new Map(), "3", 333n); // 999
    const undone = post(book, { kind: "reversal", quantity: parseQuantity("3"), from: S, undoes: { lineValue } });
    expect(undone.lineValue).toBe(999n);
    expect(undone.book.get(S)).toEqual({ quantity: 0n, value: 0n });
    // Reversing a consumption puts the same value back from outside.
    const used = post(book, { kind: "consumption", quantity: parseQuantity("1"), from: S });
    const back = post(used.book, { kind: "reversal", quantity: parseQuantity("1"), to: S, undoes: { lineValue: used.lineValue } });
    expect(back.book.get(S)).toEqual(book.get(S));
  });
});

/** A small deterministic generator, so a failure repeats. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("stock ledger properties", () => {
  const LOCS = [S, "store-2", H1, H2, "holder-3"];

  for (let seed = 1; seed <= 40; seed += 1) {
    it(`never goes negative and balances to the movements (seed ${seed})`, () => {
      const next = rng(seed);
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!;
      let book: Book = new Map();
      let inQty = 0n;
      let outQty = 0n;
      let inValue = 0n;
      let outValue = 0n;
      const log: { kind: string; quantity: bigint; from?: string; to?: string; lineValue: bigint; index: number; reversed?: boolean }[] = [];
      for (let step = 0; step < 120; step += 1) {
        const quantity = BigInt(1 + Math.floor(next() * 4_000)); // up to 4.000
        const roll = next();
        const attempt = (line: Parameters<typeof post>[1]) => {
          try {
            const r = post(book, line);
            book = r.book;
            log.push({ kind: line.kind, quantity: line.quantity, ...(line.from ? { from: line.from } : {}), ...(line.to ? { to: line.to } : {}), lineValue: r.lineValue, index: log.length });
            return r.lineValue;
          } catch (e) {
            if (!(e instanceof StockError)) throw e;
            return null;
          }
        };
        if (roll < 0.25) {
          const v = attempt({ kind: "receipt", quantity, unitCost: BigInt(1 + Math.floor(next() * 5_000)), to: pick(["store-2", S]) });
          if (v !== null) {
            inQty += quantity;
            inValue += v;
          }
        } else if (roll < 0.45) {
          attempt({ kind: "issue", quantity, from: pick([S, "store-2"]), to: pick([H1, H2, "holder-3"]) });
        } else if (roll < 0.6) {
          const v = attempt({ kind: "consumption", quantity, from: pick([H1, H2, "holder-3"]) });
          if (v !== null) {
            outQty += quantity;
            outValue += v;
          }
        } else if (roll < 0.7) {
          attempt({ kind: "return", quantity, from: pick([H1, H2, "holder-3"]), to: pick([S, "store-2"]) });
        } else if (roll < 0.8) {
          attempt({ kind: "transfer", quantity, from: S, to: "store-2" });
        } else if (roll < 0.9) {
          const v = attempt({ kind: "write_off", quantity, from: pick(LOCS) });
          if (v !== null) {
            outQty += quantity;
            outValue += v;
          }
        } else {
          // Reverse an earlier line that has not been reversed.
          const open = log.filter((l) => !l.reversed && l.kind !== "reversal");
          if (open.length) {
            const orig = pick(open);
            const v = attempt({ kind: "reversal", quantity: orig.quantity, ...(orig.to ? { from: orig.to } : {}), ...(orig.from ? { to: orig.from } : {}), undoes: { lineValue: orig.lineValue } });
            if (v !== null) {
              orig.reversed = true;
              if (!orig.from) {
                inQty -= orig.quantity; // reversed a receipt: stock left to outside
                inValue -= v;
              } else if (!orig.to) {
                outQty -= orig.quantity; // reversed a consumption: stock came back
                outValue -= v;
              }
            }
          }
        }
        for (const p of book.values()) {
          expect(p.quantity).toBeGreaterThanOrEqual(0n);
          expect(p.value).toBeGreaterThanOrEqual(0n);
          if (p.quantity === 0n) expect(p.value).toBe(0n);
        }
      }
      const totalQty = [...book.values()].reduce((a, p) => a + p.quantity, 0n);
      const totalValue = [...book.values()].reduce((a, p) => a + p.value, 0n);
      expect(totalQty).toBe(inQty - outQty);
      expect(totalValue).toBe(inValue - outValue);
    });
  }
});

describe("serial machine", () => {
  it("allows the documented life and nothing else", () => {
    let s = nextSerialStatus(null, "register");
    expect(s).toBe("in_store");
    s = nextSerialStatus(s, "issue");
    expect(s).toBe("issued");
    s = nextSerialStatus(s, "install");
    expect(s).toBe("installed");
    s = nextSerialStatus(s, "remove");
    expect(s).toBe("removed");
    expect(nextSerialStatus(s, "return")).toBe("in_store");
    expect(nextSerialStatus("installed", "retire")).toBeNull(); // remove it first
    expect(nextSerialStatus("retired", "return")).toBeNull();
    expect(nextSerialStatus("in_store", "register")).toBeNull();
    expect(nextSerialStatus("in_store", "install")).toBeNull();
  });
  it("covers every status and event, and holds only stock the organization still has", () => {
    expect(Object.keys(SERIAL_MOVES).sort()).toEqual([...SERIAL_EVENT_KINDS].sort());
    for (const m of Object.values(SERIAL_MOVES)) expect(SERIAL_STATUSES).toContain(m.to);
    expect(HELD_STATUSES).not.toContain("installed");
    expect(HELD_STATUSES).not.toContain("retired");
    expect(normalizeSerial("  ab-12 ")).toBe("AB-12");
  });
});
