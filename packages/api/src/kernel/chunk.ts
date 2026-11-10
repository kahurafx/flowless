/**
 * Splits a list into pieces of at most `size`. A single Postgres statement takes at most 65,534
 * bound parameters, so a bulk insert or an `in (...)` over a big route (100,000 accounts, P5-8)
 * goes in chunks: rows x columns per statement must stay under that.
 */
export function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
