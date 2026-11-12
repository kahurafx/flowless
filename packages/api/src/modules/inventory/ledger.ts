import type { MovementKind } from "@flowless/shared-types";
import { roundDiv, UNIT, valueOf } from "./quantity";

/*
 * The stock ledger's arithmetic (I-01), pure. A position is what one location holds of one item,
 * summed from movements: quantity in thousandths and value in minor units. Each movement line carries
 * the value it moves, worked out once when it is written:
 *  - stock coming from outside (a receipt, an adjustment that adds) is quantity x unit cost, rounded once;
 *    an adjustment may omit the cost and takes the location's average;
 *  - stock leaving a location (issue, transfer, return, consumption, write-off, adjustment that removes) takes
 *    the location's weighted average: quantity x value / quantity on hand, rounded once, and the whole
 *    value when the whole quantity leaves, so a location that empties holds nothing;
 *  - a reversal moves back what the original moved (never more than the source holds).
 * FIFO is not built: the valuation method is "weighted_average" and the setting names no other.
 */

export interface Position {
  quantity: bigint;
  value: bigint;
}

export const EMPTY: Position = { quantity: 0n, value: 0n };

/** A refusal with a message for the person, not a bug. */
export class StockError extends Error {}

/** The average cost of what a position holds, per whole unit, rounded half up; null when it holds none. */
export function averageCost(p: Position): bigint | null {
  return p.quantity > 0n ? roundDiv(p.value * UNIT, p.quantity) : null;
}

/** The value of `quantity` leaving `from`: weighted average, rounded once, all of it when everything leaves. */
export function valueLeaving(from: Position, quantity: bigint): bigint {
  if (quantity > from.quantity) throw new StockError("Not enough stock there: it holds less than that");
  if (quantity === from.quantity) return from.value;
  return roundDiv(quantity * from.value, from.quantity);
}

export interface Line {
  kind: MovementKind;
  quantity: bigint;
  /** Minor units per unit, when the caller states one (receipt, adjustment that adds). */
  unitCost?: bigint | null;
  from: Position | null;
  to: Position | null;
  /** A reversal: the value the original line moved, and whether its stock came from outside. */
  undoes?: { lineValue: bigint };
}

/** What one line moves, or a StockError. `from` null means the stock comes from outside, `to` null that it leaves. */
export function lineValue(line: Line): bigint {
  if (line.quantity <= 0n) throw new StockError("The quantity must be more than zero");
  if (line.from) {
    const sourceHolds = line.quantity <= line.from.quantity;
    if (!sourceHolds) throw new StockError("Not enough stock there: it holds less than that");
    if (line.undoes) return line.quantity === line.from.quantity ? line.from.value : min(line.undoes.lineValue, line.from.value);
    return valueLeaving(line.from, line.quantity);
  }
  // Coming from outside.
  if (line.undoes) return line.undoes.lineValue;
  if (line.unitCost != null) return valueOf(line.quantity, line.unitCost);
  const avg = line.to ? averageCost(line.to) : null;
  if (avg == null) throw new StockError("Give a unit cost: there is no stock there to take an average from");
  return valueOf(line.quantity, avg);
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** Positions after a line, by location key. */
export type Book = Map<string, Position>;

export function positionOf(book: Book, key: string): Position {
  return book.get(key) ?? EMPTY;
}

/** Applies a line to a book (a copy), computing its value first. Returns the new book and the line's value. */
export function post(book: Book, line: { kind: MovementKind; quantity: bigint; unitCost?: bigint | null; from?: string | null; to?: string | null; undoes?: { lineValue: bigint } }): { book: Book; lineValue: bigint } {
  const from = line.from ? positionOf(book, line.from) : null;
  const to = line.to ? positionOf(book, line.to) : null;
  const value = lineValue({ kind: line.kind, quantity: line.quantity, unitCost: line.unitCost ?? null, from, to, ...(line.undoes ? { undoes: line.undoes } : {}) });
  const next: Book = new Map(book);
  if (line.from && from) next.set(line.from, { quantity: from.quantity - line.quantity, value: from.value - value });
  if (line.to && to) next.set(line.to, { quantity: to.quantity + line.quantity, value: to.value + value });
  return { book: next, lineValue: value };
}
