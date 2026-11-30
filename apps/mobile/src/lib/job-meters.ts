import { readJobMeter, type JobMeter, type JobMeterReads } from "@flowless/shared-types";
import { inChunks } from "./readings";
import type { WorkOrder } from "./types";

/*
 * What the phone keeps of the meter behind each open reading job (M-12, NF-41), so a dial the meter cannot show is
 * refused offline. Fetched with the job pull (two reads a job, capped) and keyed by the job: an entry is only ever read
 * after its job was raised, so it can't describe an older meter than the one the job is about.
 */

/** A cached meter; `id` is the work order's. */
export type CachedJobMeter = JobMeter & { id: string };

export const MAX_JOB_METERS = 50;

export type JobMeterTarget = { id: string; servicePointId: string; raisedAt: Date };

type Order = Pick<WorkOrder, "id" | "kind" | "status" | "assetModule" | "assetId" | "createdAt" | "assignedToUserId">;

/** The open reading jobs worth asking about, this person's first. */
export function jobMeterTargets(orders: readonly Order[], userId: string, max: number = MAX_JOB_METERS): JobMeterTarget[] {
  const open = orders.flatMap((o) =>
    o.kind === "bulk_reading" && o.assetModule === "accounts" && o.assetId && (o.status === "pending" || o.status === "in_progress" || o.status === "blocked")
      ? [{ mine: o.assignedToUserId === userId, target: { id: o.id, servicePointId: o.assetId, raisedAt: o.createdAt } }]
      : [],
  );
  return open
    .sort((a, b) => Number(b.mine) - Number(a.mine))
    .slice(0, max)
    .map((o) => o.target);
}

/**
 * Asks about each target and returns how the cache changes: an answer replaces the job's entry (or removes it when the
 * meter isn't certain), a failed read keeps what was there, and jobs no longer asked about are dropped. The change is a
 * function so it applies to the cache as it is when it lands.
 */
export async function readJobMeters(targets: readonly JobMeterTarget[], reads: JobMeterReads): Promise<(current: readonly CachedJobMeter[]) => CachedJobMeter[]> {
  const answers = await inChunks(targets, 5, async (t) => ({
    id: t.id,
    meter: await readJobMeter(reads, t).catch(() => undefined),
  }));
  return (current) =>
    answers.flatMap(({ id, meter }) => {
      if (meter === undefined) return current.filter((c) => c.id === id);
      return meter ? [{ id, ...meter }] : [];
    });
}
