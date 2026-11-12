import { z } from "zod";

/*
 * Debtor ageing (D-06), pure: no I/O. An account's open items (from Billing's `agedBalances`) are placed in buckets by
 * days past due on `asOf`. Money is bigint minor units; every bucket is non-negative and, with the imported split
 * below, the buckets add up to what the account owes.
 *
 * Rules (owner decisions are marked):
 * - The items of an account may add up to more than its balance (unallocated credit leaves old documents open). The
 *   balance caps them and the OLDEST are cleared first, as a payment under the default allocation order would.
 * - An item with no known date, or due on or after `asOf`, is current.
 * - Imported arrears (legacy history) follow `collections.includeImportedArrears` (owner decision): off, they are NOT
 *   in the buckets and are reported separately as `imported`; on, they are in the buckets and `imported` says how much
 *   of the total they are. Either way the figure is shown, so the flag is visible.
 */

export const ageingSchema = z.object({
  /** Ascending upper limits in days past due of every bucket but the last: [0, 30, 60, 90] gives current, 1-30, 31-60, 61-90, 90+. */
  upperDays: z
    .array(z.number().int().min(0).max(3650))
    .min(1)
    .max(11)
    .refine((xs) => xs.every((x, i) => i === 0 || x > xs[i - 1]!), "Limits must increase"),
});
export type AgeingConfig = z.infer<typeof ageingSchema>;

export interface Bucket {
  key: string;
  label: string;
  /** Days past due: from (inclusive) to (inclusive); null from = anything not past due, null to = no limit. */
  fromDays: number | null;
  toDays: number | null;
}

export function bucketsFor(upperDays: readonly number[]): Bucket[] {
  const out: Bucket[] = [];
  upperDays.forEach((upper, i) => {
    const prev = i === 0 ? null : upperDays[i - 1]! + 1;
    out.push({ key: `b${i}`, label: i === 0 ? (upper === 0 ? "Current" : `Up to ${upper}`) : `${prev}-${upper}`, fromDays: prev, toDays: upper });
  });
  const last = upperDays[upperDays.length - 1]!;
  out.push({ key: `b${upperDays.length}`, label: `${last}+`, fromDays: last + 1, toDays: null });
  return out;
}

/** Whole days from `due` to `asOf` (both YYYY-MM-DD); negative or zero when not past due. */
export function daysPastDue(due: string, asOf: string): number {
  return Math.round((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 86_400_000);
}

/** The bucket index for an item: days past due (null = unknown = current) against the limits. */
export function bucketIndex(days: number | null, upperDays: readonly number[]): number {
  if (days === null) return 0;
  const i = upperDays.findIndex((upper) => days <= upper);
  return i === -1 ? upperDays.length : i;
}

export interface AgeItem {
  dueOn: string | null;
  open: bigint;
  imported: boolean;
}

export interface AgedFigures {
  /** Per bucket key, non-negative. */
  buckets: bigint[];
  /** Imported arrears after capping: outside the buckets when `includeImported` is off, inside when on. */
  imported: bigint;
  /** What the buckets add up to. */
  total: bigint;
}

/** Items after the balance caps them, oldest first (stable); an item may be reduced or dropped. */
export function capToBalance(items: readonly AgeItem[], balance: bigint): AgeItem[] {
  const sorted = items
    .map((item, order) => ({ item, order }))
    .sort((a, b) => {
      const da = a.item.dueOn ?? "9999-12-31";
      const db = b.item.dueOn ?? "9999-12-31";
      return da < db ? -1 : da > db ? 1 : a.order - b.order;
    })
    .map((x) => x.item);
  let over = sorted.reduce((s, i) => s + i.open, 0n) - (balance > 0n ? balance : 0n);
  const out: AgeItem[] = [];
  for (const item of sorted) {
    if (item.open <= 0n) continue;
    if (over > 0n) {
      const cut = over < item.open ? over : item.open;
      over -= cut;
      if (item.open - cut > 0n) out.push({ ...item, open: item.open - cut });
    } else out.push(item);
  }
  return out;
}

export function ageAccount(input: { balance: bigint; items: readonly AgeItem[]; asOf: string; upperDays: readonly number[]; includeImported: boolean }): AgedFigures {
  const buckets: bigint[] = Array.from({ length: input.upperDays.length + 1 }, () => 0n);
  let imported = 0n;
  for (const item of capToBalance(input.items, input.balance)) {
    if (item.imported) {
      imported += item.open;
      if (!input.includeImported) continue;
    }
    const days = item.dueOn === null ? null : daysPastDue(item.dueOn, input.asOf);
    buckets[bucketIndex(days, input.upperDays)]! += item.open;
  }
  return { buckets, imported, total: buckets.reduce((s, b) => s + b, 0n) };
}

export function addFigures(into: bigint[], from: readonly bigint[]): void {
  from.forEach((v, i) => {
    into[i] = (into[i] ?? 0n) + v;
  });
}
