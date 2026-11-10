import type { Transaction } from "@flowless/db";

/*
 * Memoizes a read for the life of one transaction (P5-8). A billing job reads the same few
 * facts (settings, licences, currency) from several helpers; inside one transaction they
 * cannot change under it for our purposes, so each is loaded once per transaction object and
 * dropped with it. NOT a cross-transaction cache: a new job or request starts empty, so no
 * setting, licence or tariff change is ever missed. Do not memoize a value the same
 * transaction writes and re-reads.
 */
const memos = new WeakMap<object, Map<string, Promise<unknown>>>();

export function memoInTx<T>(tx: Transaction, key: string, load: () => Promise<T>): Promise<T> {
  let m = memos.get(tx);
  if (!m) memos.set(tx, (m = new Map()));
  let hit = m.get(key) as Promise<T> | undefined;
  if (!hit) {
    hit = load();
    m.set(key, hit);
    const table = m;
    hit.catch(() => table.delete(key));
  }
  return hit;
}
