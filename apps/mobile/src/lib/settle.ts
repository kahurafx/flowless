import type { ReadingOutcome } from "@flowless/shared-types";
import type { RoundTask } from "./readings";
import type { Op, SyncItem } from "./sync/ops";

/*
 * Clean synced work off the phone (Phase 9 P1b, U-02, NF-41). Free of React and of the network.
 *
 * A finished reading task or work order leaves the local store only when the server has CONFIRMED
 * everything the phone sent for it, photos included. Never on a timer, and never while any item for
 * it is unsent, failed, refused or under review. A confirmed MISSED visit (kind `attempt`, no reading)
 * does not finish a task: the task stays, showing its miss, so the technician can retry; only a confirmed
 * reading visit settles it (owner decision, Phase 9 P1c). A new snapshot from the office has new task ids,
 * so it replaces the round; a tombstone stops a stale pull from bringing a removed task back.
 */

const DAY_MS = 86_400_000;

/** The server has the whole item, photos included (the item only gets a final status when all its ops are answered). */
export const isConfirmed = (item: Pick<SyncItem, "status">) => item.status === "applied" || item.status === "unchanged" || item.status === "replayed";
/** Synced, but a reviewer must look (a held or conflicting reading). It stays until resolved. */
export const isUnderReview = (item: Pick<SyncItem, "status">) => item.status === "conflict" || item.status === "stale";
const isVisit = (item: Pick<SyncItem, "kind">) => item.kind === "reading" || item.kind === "attempt";

/* ---------- tombstones ---------- */

/** A removed task or order: its id, so a pull that still lists it does not bring it back. */
export type Tombstone = { id: string; kind: "task" | "order"; at: string };

export const removedIds = (ts: readonly Tombstone[], kind: Tombstone["kind"]): Set<string> => new Set(ts.filter((t) => t.kind === kind).map((t) => t.id));

/**
 * Task tombstones matter only while their snapshot is still the round on offer; a newer snapshot has new
 * task ids. Order tombstones age out after 30 days (the phone lists only recent finished jobs).
 */
export function pruneTombstones(ts: readonly Tombstone[], liveSnapshotIds: ReadonlySet<string>, nowMs: number): Tombstone[] {
  const out = ts.filter((t) => (t.kind === "task" ? liveSnapshotIds.has(t.id.split(":")[0] ?? "") : nowMs - new Date(t.at).getTime() <= 30 * DAY_MS));
  return out.length === ts.length ? (ts as Tombstone[]) : out;
}

/* ---------- last reading per meter ---------- */

/** The last valid reading the phone took and the server confirmed, one per meter: baseline for the next task on that meter. */
export type LastReading = { meterId: string; value: number; readAt: Date };

/** Newer wins; one entry per meter. Entries older than 62 days go (a cycle is about a month). */
export function keepLastReading(cache: readonly LastReading[], next: LastReading, nowMs: number): LastReading[] {
  const cur = cache.find((c) => c.meterId === next.meterId);
  const merged = cur && cur.readAt.getTime() >= next.readAt.getTime() ? [...cache] : [...cache.filter((c) => c.meterId !== next.meterId), next];
  return merged.filter((c) => nowMs - c.readAt.getTime() <= 62 * DAY_MS);
}

/* ---------- done today ---------- */

/** Display data for a finished visit, shown read-only on the reading screen. Never read by sync or validation. */
export type DoneVisit = {
  /** The sync item's id. */
  id: string;
  accountNumber: string | null;
  customerName: string | null;
  address: string | null;
  meterSerial: string | null;
  outcome: ReadingOutcome;
  value: number | null;
  /** When the visit happened (ISO). */
  at: string;
  sync: "synced" | "review";
  /** The reading task this visit was for (a miss leaves it open: the screen checks whether it is still on the round). */
  taskId?: string | null;
};

/** Local calendar day (device time zone) as a comparable key. */
export const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The list as it should show now: only today's visits, newest first. Cheap enough to call on render. */
export function visibleDone(done: readonly DoneVisit[], now: Date): DoneVisit[] {
  const today = localDay(now);
  return done.filter((d) => localDay(new Date(d.at)) === today).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** Drop yesterday's. The same array when nothing goes, so a no-op does not rewrite storage. */
export function clearYesterday(done: readonly DoneVisit[], now: Date): DoneVisit[] {
  const kept = done.filter((d) => localDay(new Date(d.at)) === localDay(now));
  return kept.length === done.length ? (done as DoneVisit[]) : kept;
}

const visitOp = (item: SyncItem) => item.ops?.find((o): o is Extract<Op, { proc: "metering.attempts.record" }> => o.proc === "metering.attempts.record");

/** Add the visits that reached the server today (confirmed, or held for review) and are not listed yet. */
export function collectDone(done: readonly DoneVisit[], queue: readonly SyncItem[], tasks: readonly RoundTask[], now: Date): DoneVisit[] {
  const have = new Set(done.map((d) => d.id));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const today = localDay(now);
  const added: DoneVisit[] = [];
  for (const item of queue) {
    if (!isVisit(item) || have.has(item.id) || !(isConfirmed(item) || isUnderReview(item))) continue;
    const op = visitOp(item);
    if (!op) continue;
    const at = op.input.attemptedAt;
    if (localDay(new Date(at)) !== today) continue;
    const t = item.taskId ? byId.get(item.taskId) : undefined;
    added.push({
      id: item.id,
      accountNumber: t?.accountNumber ?? (item.assetName || null),
      customerName: t?.customerName ?? null,
      address: t?.address ?? null,
      meterSerial: t?.meter?.serial ?? null,
      outcome: op.input.outcome,
      value: op.input.reading?.value ?? null,
      at,
      sync: isConfirmed(item) ? "synced" : "review",
      taskId: item.taskId ?? null,
    });
  }
  return added.length === 0 ? (done as DoneVisit[]) : clearYesterday([...done, ...added], now);
}

/* ---------- settling reading tasks ---------- */

/**
 * Task ids whose READING the server has confirmed in full: at least one reading item confirmed and every
 * other item for the task confirmed or discarded. One unsent, failed, refused or reviewed item keeps it.
 * A confirmed miss alone never settles a task (it stays for a retry).
 */
export function confirmedTaskIds(queue: readonly SyncItem[]): Set<string> {
  const state = new Map<string, { visit: boolean; open: boolean }>();
  for (const item of queue) {
    if (!item.taskId || item.status === "dropped") continue;
    const s = state.get(item.taskId) ?? { visit: false, open: false };
    if (isConfirmed(item)) s.visit ||= item.kind === "reading";
    else s.open = true;
    state.set(item.taskId, s);
  }
  return new Set([...state].filter(([, s]) => s.visit && !s.open).map(([id]) => id));
}

export type StoreState = { tasks: RoundTask[]; removed: Tombstone[]; lastReadings: LastReading[]; done: DoneVisit[] };

/** Move what the server confirmed out of the task store: the visit to the day's list, the reading to the per-meter cache, the id to the tombstones. */
export function settleTasks(s: StoreState, queue: readonly SyncItem[], now: Date): StoreState {
  const done = collectDone(s.done, queue, s.tasks, now);
  const ids = confirmedTaskIds(queue);
  const going = s.tasks.filter((t) => ids.has(t.id));
  if (going.length === 0) return done === s.done ? s : { ...s, done };
  let lastReadings = s.lastReadings;
  for (const t of going) {
    const items = queue.filter((i) => i.taskId === t.id && isConfirmed(i));
    // A meter change on the task makes the task's meter a different one from the one read: leave the cache to the server then.
    if (!t.meterId || items.some((i) => i.kind === "meter")) continue;
    const reads = items.map((i) => visitOp(i)?.input.reading).filter((r): r is NonNullable<typeof r> => !!r);
    for (const r of reads) lastReadings = keepLastReading(lastReadings, { meterId: t.meterId, value: r.value, readAt: new Date(r.readAt) }, now.getTime());
  }
  const gone = new Set(going.map((t) => t.id));
  return {
    tasks: s.tasks.filter((t) => !gone.has(t.id)),
    removed: [...s.removed, ...going.filter((t) => !s.removed.some((r) => r.id === t.id)).map((t): Tombstone => ({ id: t.id, kind: "task", at: now.toISOString() }))],
    lastReadings,
    done,
  };
}

/* ---------- settling work orders ---------- */

/** Every work order an item touches: its own `workOrderId`, or the one named inside its ops. */
export function workOrdersOf(item: SyncItem): string[] {
  const ids = new Set<string>();
  if (item.workOrderId) ids.add(item.workOrderId);
  for (const op of item.ops ?? []) {
    const input = op.input as { workOrderId?: string };
    if (input.workOrderId) ids.add(input.workOrderId);
    if ((op as { workOrderId?: string }).workOrderId) ids.add((op as { workOrderId: string }).workOrderId);
  }
  return [...ids];
}

/** Completed orders of this person whose every item the server confirmed (photos included). Orders with no item of ours are left alone. */
export function settledOrderIds(orders: readonly { id: string; status: string }[], queue: readonly SyncItem[]): Set<string> {
  const state = new Map<string, { any: boolean; open: boolean }>();
  for (const item of queue) {
    if (item.status === "dropped") continue;
    for (const id of workOrdersOf(item)) {
      const s = state.get(id) ?? { any: false, open: false };
      if (isConfirmed(item)) s.any = true;
      else s.open = true;
      state.set(id, s);
    }
  }
  return new Set(orders.filter((o) => o.status === "completed" && state.get(o.id)?.any && !state.get(o.id)?.open).map((o) => o.id));
}

export function settleOrders<O extends { id: string; status: string }>(orders: readonly O[], removed: readonly Tombstone[], queue: readonly SyncItem[], now: Date): { orders: O[]; removed: Tombstone[] } {
  const ids = settledOrderIds(orders, queue);
  if (ids.size === 0) return { orders: orders as O[], removed: removed as Tombstone[] };
  return {
    orders: orders.filter((o) => !ids.has(o.id)),
    removed: [...removed, ...[...ids].filter((id) => !removed.some((r) => r.id === id)).map((id): Tombstone => ({ id, kind: "order", at: now.toISOString() }))],
  };
}
