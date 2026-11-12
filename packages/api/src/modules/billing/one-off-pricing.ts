/*
 * Pure pricing of a one-off charge (I-05): quantity is a decimal with at most three places, money is bigint minor
 * units, and the line is rounded half up once. No floats.
 */

export type OneOffPricing =
  /** The charge item's amount in force is the price of one unit. */
  | { kind: "charge_item_price" }
  /** The caller's price of one unit. */
  | { kind: "unit_price"; unitPrice: bigint }
  /** The caller worked out the whole line (for example cost plus a markup). */
  | { kind: "total"; amount: bigint };

const QUANTITY = /^(\d{1,15})(?:\.(\d{1,3}))?$/;

/** "2.5" gives 2500n thousandths; null when it is not a positive plain decimal. */
export function quantityMilli(text: string): bigint | null {
  const m = QUANTITY.exec(text.trim());
  if (!m) return null;
  const milli = BigInt(m[1]!) * 1000n + BigInt((m[2] ?? "").padEnd(3, "0") || "0");
  return milli > 0n ? milli : null;
}

/** n / d rounded half up for n >= 0, d > 0. */
export const roundHalfUp = (n: bigint, d: bigint) => (2n * n + d) / (2n * d);

/** The line amount in minor units; `unit` is the charge item's amount in force (only used by `charge_item_price`). */
export function oneOffAmount(quantity: string, pricing: OneOffPricing, unit: bigint | null): bigint | null {
  if (pricing.kind === "total") return pricing.amount;
  const milli = quantityMilli(quantity);
  if (milli === null) return null;
  const price = pricing.kind === "unit_price" ? pricing.unitPrice : unit;
  if (price === null) return null;
  return roundHalfUp(milli * price, 1000n);
}
