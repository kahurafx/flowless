import type { Transaction } from "@flowless/db";
import { installation, meter } from "@flowless/db/schema/metering";
import { and, desc, eq, isNull, lte, or, sql } from "drizzle-orm";
import type { UserActionEnv } from "../../kernel/action-env";
import { jobPhotos } from "./job-readings";
import { recordReading, type Recorded } from "./readings";

/*
 * Published for Billing's disconnection (B-12, M-02): which customer meter is installed at a
 * service point now, and the one write Billing makes, the final reading, through the same
 * `recordReading` as every reading (validation, exception for a blocking flag, event).
 */

/** The customer meter installed (not removed) at the service point; null when there is none. */
export async function currentMeterOf(tx: Transaction, servicePointId: string): Promise<{ meterId: string; dialDigits: number } | null> {
  const [row] = await tx
    .select({ meterId: meter.id, dialDigits: meter.dialDigits })
    .from(installation)
    .innerJoin(meter, eq(meter.id, installation.meterId))
    .where(and(eq(installation.servicePointId, servicePointId), isNull(installation.removedAt), eq(meter.kind, "customer")))
    .limit(1);
  return row ?? null;
}

/**
 * The customer meter that was installed at a service point at an instant, removed or closed since or not (B-12):
 * Billing prices a final bill from what was recorded at the disconnection, not from what is installed now. An
 * installation covers its removal instant (the same rule `recordReading` uses). Null when no customer meter covered it.
 */
export async function meterInstalledAt(tx: Transaction, servicePointId: string, at: Date): Promise<{ meterId: string; dialDigits: number } | null> {
  const [row] = await tx
    .select({ meterId: meter.id, dialDigits: meter.dialDigits })
    .from(installation)
    .innerJoin(meter, eq(meter.id, installation.meterId))
    .where(and(eq(installation.servicePointId, servicePointId), eq(meter.kind, "customer"), lte(installation.installedAt, at), or(isNull(installation.removedAt), sql`${installation.removedAt} >= ${at.toISOString()}::timestamptz`)))
    .orderBy(desc(installation.installedAt))
    .limit(1);
  return row ?? null;
}

/**
 * Records the final reading of a disconnection. `id` is derived by the caller from the
 * disconnection event (`finalReadingId`), so a retry returns the same reading (M-04). `workOrderId`: the field job it was
 * read on; the job's first uploaded photo becomes the reading's evidence.
 */
export async function recordFinalReading(
  env: UserActionEnv,
  input: { id: string; meterId: string; value: number; readAt: Date; rolloverConfirmed?: boolean; note?: string; workOrderId?: string | undefined },
): Promise<Recorded> {
  const [photoFileId] = input.workOrderId ? await jobPhotos(env.tx, input.workOrderId) : [];
  return recordReading(
    env,
    { id: input.id, meterId: input.meterId, value: input.value, readAt: input.readAt, quality: "good", note: input.note ?? "Final reading at disconnection", rolloverConfirmed: input.rolloverConfirmed ?? false, photoFileId },
    { source: "office", purpose: "final" },
  );
}
