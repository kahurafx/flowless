import type { Transaction } from "@flowless/db";
import { chunks } from "../../kernel/chunk";
import { organizationToday } from "../../kernel/regional";

/** Today's date in the organization's time zone (the day overdue is counted from). */
export const todayOf = (tx: Transaction, now: Date = new Date()): Promise<string> => organizationToday(tx, now);

const CHUNK = 5000;

/** Runs a read over account ids in pieces (one statement takes at most 65,534 bound parameters) and merges the maps. */
export async function mapInChunks<V>(ids: readonly string[], read: (chunk: string[]) => Promise<Map<string, V>>): Promise<Map<string, V>> {
  const out = new Map<string, V>();
  for (const piece of chunks(ids, CHUNK)) for (const [k, v] of await read(piece)) out.set(k, v);
  return out;
}
