import { SyncFailure, type ItemProgress, type Op, type OpOutcome, type SyncItem, type SyncStatus, type Transport, type UploadResume } from "./ops";

/**
 * The sync loop, free of React and of the network so it can be tested in Node. The app hands it the
 * unsent items (oldest first) and a `Transport`; it sends each item's ops in order and reports how
 * each item ended.
 *
 *  - Items go up in the order they were made, in bounded batches (NF-14): after each batch the answers
 *    are handed to the app in one go, so a day's thousand items do not mean a thousand state changes
 *    and a kill loses at most one batch of answers (the resend is a replay on the server).
 *  - Each item remembers how far it got (`progress`): ops the server already answered are not sent
 *    again, and an upload resumes with the presigned URL it already has.
 *  - A thrown `SyncFailure("connection")` (or any error that is not a `SyncFailure`) means the phone
 *    could not reach the server: the item is `failed` and the run stops, so nothing overtakes it.
 *  - A `SyncFailure("server")` (5xx, something the op depends on has not arrived) fails only that item.
 *    Reading visits on other service points do not depend on it and carry on, up to
 *    `maxServerFailures` in a row; anything on the same service point waits behind it. A failed item
 *    that is not an independent reading visit holds up everything behind it.
 *  - A `rejected` answer is the server saying no to this op. Its item stops there (later ops in the
 *    item depend on it) but the rest of the queue carries on.
 *  - `stale` keeps the log as history; `conflict` (another reader or the office already has a reading
 *    for the cycle) is kept by the server and shown as under review. Neither is a failure.
 */

export const isUnsent = (item: Pick<SyncItem, "status">) => item.status === "queued" || item.status === "failed";

/** Reading visits do not depend on each other unless they are on the same service point (`key`). */
export const isIndependent = (item: Pick<SyncItem, "kind" | "key">) => (item.kind === "reading" || item.kind === "attempt") && !!item.key;

/**
 * The item shows the most telling answer: rejected beats conflict, which beats stale, which beats
 * applied (something really changed), which beats "already received" and "no change needed".
 */
const WEIGHT: Record<OpOutcome["outcome"], number> = { unchanged: 1, replayed: 1, applied: 2, stale: 3, conflict: 4, rejected: 5 };
export function worse(current: OpOutcome["outcome"] | null, next: OpOutcome["outcome"]): OpOutcome["outcome"] {
  return current === null || WEIGHT[next] > WEIGHT[current] ? next : current;
}

export type ItemUpdate = Pick<SyncItem, "status"> & { error?: string | undefined; progress?: ItemProgress | undefined; tries?: number; syncedAt?: string };

export type SyncRun = {
  /** Items that reached an answer (anything but failed). */
  sent: number;
  /** The item that didn't get through and stopped the run, if any. */
  stoppedAt: string | null;
  /** Some item came back rejected or stale. */
  refused: boolean;
  /** Items the server kept but holds for review because another reading exists for the cycle. */
  conflicts: number;
  /** Items that failed on the server's side and were passed over, or waited behind one that did. */
  failed: number;
  total: number;
  /** The run was cut short by `shouldStop` (the phone went offline). */
  interrupted: boolean;
};

export type RunOptions = {
  /** Items per batch (default 25). */
  batchSize?: number;
  /** Server-side failures in a row before the run gives up (default 3). */
  maxServerFailures?: number;
  /** Receives each batch's answers together. Default: `update` once per item. */
  applyBatch?: (patches: readonly [string, ItemUpdate][]) => void;
  onProgress?: (p: { done: number; total: number }) => void;
  /** Checked between items; true ends the run cleanly. */
  shouldStop?: () => boolean;
  now?: () => number;
};

export const DEFAULT_BATCH = 25;

export async function runQueue(
  due: readonly SyncItem[],
  transport: Transport,
  update: (id: string, patch: ItemUpdate) => void,
  options: RunOptions = {},
): Promise<SyncRun> {
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH);
  const maxServerFailures = options.maxServerFailures ?? 3;
  const now = options.now ?? Date.now;
  const run: SyncRun = { sent: 0, stoppedAt: null, refused: false, conflicts: 0, failed: 0, total: due.length, interrupted: false };
  const blockedKeys = new Set<string>();
  let serverFailures = 0;
  let barrier = false;

  const apply = options.applyBatch ?? ((patches) => patches.forEach(([id, patch]) => update(id, patch)));
  let pending = new Map<string, ItemUpdate>();
  const flush = () => {
    if (pending.size === 0) return;
    const out = [...pending];
    pending = new Map();
    apply(out);
  };

  for (let start = 0; start < due.length; start += batchSize) {
    for (const item of due.slice(start, start + batchSize)) {
      if (options.shouldStop?.()) {
        run.interrupted = true;
        flush();
        return run;
      }
      // An earlier item failed and this one must not overtake it.
      if (barrier || (item.key && blockedKeys.has(item.key))) {
        run.failed++;
        continue;
      }
      let progress: ItemProgress = item.progress ?? { opsDone: 0 };
      const remember = () => {
        pending.set(item.id, { status: item.status, progress, ...(item.tries ? { tries: item.tries } : {}) });
      };
      try {
        const ops = item.ops ?? [];
        for (let i = progress.opsDone; i < ops.length; i++) {
          const res = await transport.send(ops[i]!, {
            resume: progress.upload,
            now,
            checkpoint: (resume: UploadResume) => {
              progress = { ...progress, upload: resume };
              remember();
              flush();
            },
          });
          const worst = worse(progress.worst ?? null, res.outcome);
          const keepsReason = worst !== progress.worst && (res.outcome === "rejected" || res.outcome === "stale" || res.outcome === "conflict");
          const reason = keepsReason ? res.reason : progress.reason;
          const base = { worst, ...(reason ? { reason } : {}) };
          if (res.outcome === "rejected") {
            // Not counted as done: a retry sends this op again.
            progress = { opsDone: i, ...base };
            break;
          }
          progress = { opsDone: i + 1, ...base };
        }
        // An item with no ops (nothing to tell the server) is simply done.
        const status: SyncStatus = progress.worst ?? "applied";
        if (status === "rejected" || status === "stale") run.refused = true;
        if (status === "conflict") run.conflicts++;
        run.sent++;
        serverFailures = 0;
        pending.set(item.id, { status, error: progress.reason, progress: { opsDone: progress.opsDone, ...(progress.worst ? { worst: progress.worst } : {}), ...(progress.reason ? { reason: progress.reason } : {}) }, syncedAt: new Date(now()).toISOString() });
        options.onProgress?.({ done: run.sent, total: run.total });
      } catch (err) {
        const tries = (item.tries ?? 0) + 1;
        pending.set(item.id, { status: "failed", error: err instanceof Error ? err.message : "Couldn't reach the server", progress, tries });
        run.failed++;
        const serverSide = err instanceof SyncFailure && err.kind === "server";
        if (serverSide && ++serverFailures < maxServerFailures) {
          if (isIndependent(item)) blockedKeys.add(item.key!);
          else barrier = true;
          continue;
        }
        run.stoppedAt = item.id;
        flush();
        return run;
      }
    }
    flush();
  }
  flush();
  return run;
}

/** What a sync run tells the person. The worst thing that happened wins. */
export function syncMessage(run: { stopped: boolean; pulled: boolean; sent: number; refused: boolean; conflicts?: number; failed?: number; interrupted?: boolean }): { message: string; cue?: "success" | "warning" } {
  if (run.stopped) return { message: "Couldn't upload everything. Try again when you have signal.", cue: "warning" };
  if (run.interrupted) return { message: `Stopped. ${run.sent} uploaded so far; the rest will go next time.`, cue: "warning" };
  if (run.failed) return { message: `${run.sent} uploaded. ${run.failed} didn't go through and will be tried again.`, cue: "warning" };
  if (!run.pulled) return { message: run.sent ? "Changes uploaded, but couldn't refresh. Try again when you have signal." : "Couldn't reach the server", cue: "warning" };
  if (run.refused) return { message: "Some changes weren't applied. Check the sync screen.", cue: "warning" };
  if (run.conflicts) return { message: `Changes uploaded. ${run.conflicts} reading${run.conflicts === 1 ? " is" : "s are"} under review.`, cue: "success" };
  return run.sent ? { message: "Changes uploaded", cue: "success" } : { message: "Already up to date" };
}

/** Files an item would upload, for cleaning up the phone when it is discarded. */
export const uploadPaths = (ops: readonly Op[] = []) => ops.flatMap((op) => (op.proc === "files.upload" ? [op.input.path] : []));
