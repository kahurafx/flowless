import type { SyncItem } from "./ops";
import { isUnsent } from "./queue";

/*
 * The queue must not grow without bound (NF-41): a technician's phone holds a day's thousand visits, and
 * the same phone is used for weeks. Unsent items and rejected ones (the person must decide) are never
 * dropped; confirmed ones age out and are capped; conflict and stale ones wait longer for a reviewer. The
 * photo bytes are deleted by the transport as soon as the server confirms them, and `discardItem` removes
 * the files of an item the person drops, so pruning an item removes only its record.
 */

export const DAY_MS = 86_400_000;
export type PrunePolicy = {
  /** Confirmed items older than this go (default 3 days). */
  keepSyncedMs: number;
  /** Never more than this many confirmed items, newest kept (default 200). */
  keepSyncedMax: number;
  /** Conflict and stale items wait for a reviewer; they stay longer (default 14 days). */
  keepReviewMs: number;
};
export const DEFAULT_PRUNE: PrunePolicy = { keepSyncedMs: 3 * DAY_MS, keepSyncedMax: 200, keepReviewMs: 14 * DAY_MS };

const sentAt = (i: SyncItem) => new Date(i.syncedAt ?? i.at).getTime();

/** The queue (newest first, as the app keeps it) without the items that have aged out or exceed the cap. The same array when nothing goes. */
export function pruneQueue(queue: readonly SyncItem[], nowMs: number, policy: PrunePolicy = DEFAULT_PRUNE): SyncItem[] {
  let keptSynced = 0;
  const out = queue.filter((i) => {
    if (isUnsent(i) || i.status === "rejected") return true;
    if (i.status === "dropped") return false;
    if (i.status === "conflict" || i.status === "stale") return nowMs - sentAt(i) <= policy.keepReviewMs;
    // Applied, unchanged, replayed: done. Newest first, so the cap keeps the most recent.
    if (nowMs - sentAt(i) > policy.keepSyncedMs) return false;
    return ++keptSynced <= policy.keepSyncedMax;
  });
  return out.length === queue.length ? (queue as SyncItem[]) : out;
}

export type QueueSummary = { waiting: number; failed: number; rejected: number; underReview: number; sent: number; total: number };

/** The counts the Sync screen leads with, in one pass. */
export function summarize(queue: readonly SyncItem[]): QueueSummary {
  const s: QueueSummary = { waiting: 0, failed: 0, rejected: 0, underReview: 0, sent: 0, total: queue.length };
  for (const i of queue) {
    if (i.status === "queued") s.waiting++;
    else if (i.status === "failed") s.failed++;
    else if (i.status === "rejected") s.rejected++;
    else if (i.status === "conflict" || i.status === "stale") s.underReview++;
    else if (i.status !== "dropped") s.sent++;
  }
  return s;
}
