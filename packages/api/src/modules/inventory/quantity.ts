import { QUANTITY_SCALE } from "@flowless/shared-types";

/*
 * Quantities (I-01) are decimals with three places, held here as bigint thousandths and parsed from
 * and printed to strings, never floats. `numeric(18,3)` in Postgres comes back as such a string.
 */

export const UNIT = 10n ** BigInt(QUANTITY_SCALE);

const FORM = new RegExp(`^(-)?(\\d{1,15})(?:\\.(\\d{1,${QUANTITY_SCALE}}))?$`);

/** "10.5" gives 10500n. Throws on anything that is not a plain decimal with at most three places. */
export function parseQuantity(text: string): bigint {
  const m = FORM.exec(text.trim());
  if (!m) throw new Error(`"${text}" is not a quantity with at most ${QUANTITY_SCALE} decimal places`);
  const whole = BigInt(m[2]!) * UNIT;
  const fraction = BigInt((m[3] ?? "").padEnd(QUANTITY_SCALE, "0") || "0");
  return m[1] ? -(whole + fraction) : whole + fraction;
}

/** 10500n gives "10.500". */
export function formatQuantity(q: bigint): string {
  const negative = q < 0n;
  const abs = negative ? -q : q;
  const whole = abs / UNIT;
  const fraction = (abs % UNIT).toString().padStart(QUANTITY_SCALE, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

/** n / d rounded half up, for n >= 0 and d > 0: the one rounding every money line takes. */
export function roundDiv(n: bigint, d: bigint): bigint {
  return (2n * n + d) / (2n * d);
}

/** Minor units for `quantity` thousandths at `unitCost` minor units a unit, rounded once. */
export function valueOf(quantity: bigint, unitCost: bigint): bigint {
  return roundDiv(quantity * unitCost, UNIT);
}
