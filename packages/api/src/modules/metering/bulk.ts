import type { Transaction } from "@flowless/db";
import { installation, meter } from "@flowless/db/schema/metering";
import { todayIn } from "@flowless/shared-types";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { readSetting } from "../../kernel/config-store";
import { regionalSetting } from "../../kernel/regional";
import { meteringBulkSetting, type BulkScheduleEntry, type BulkTaskMode } from "./policy-settings";
import { latestActualReading } from "./reads";

/*
 * Bulk and master meters (M-12, S): meters of kind `bulk` (a DMA's inlet) or `master` (a
 * scheme) that measure supply, not a customer. They are registered, installed and read through
 * the same procedures as customer meters; their own reading schedule is the per-DMA
 * `metering.bulk_schedules` setting. This file says which are due, derived from their last
 * actual reading (valid, cleared, not an estimate: a flagged reading moves nothing until it is
 * approved); `bulk-jobs.ts` raises the reading jobs and records their results. They are never
 * on an eligibility snapshot (they are not on an account's route) and never billed.
 *
 * When a meter is due, by the schedule's mode:
 *   off        last actual reading + everyDays, else the start date; never before the start date (the end date is ignored);
 *   repeating  the same, and a due date after the end date means nothing more is due (the meter is left out). A due date
 *              up to the end date that was missed stays overdue until it is read. Reading dates are the organization's;
 *   one_off    the start date, until an actual reading dated on or after it exists; then the meter is left out.
 */

export const bulkDueInputSchema = z.object({ asOf: z.iso.date().optional() });

export interface BulkDue {
  meterId: string;
  serial: string;
  kind: "bulk" | "master";
  dmaId: string;
  servicePointId: string;
  lastReadAt: Date | null;
  /** The date this meter's reading falls due, from its DMA's schedule. */
  dueDate: string;
  due: boolean;
  /** Whether reading jobs are raised for it. */
  mode: BulkTaskMode;
}

const DAY = 86_400_000;
export const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/** The due date under one schedule given the date of the last actual reading, or null when nothing more is due. */
function dueDateOf(schedule: BulkScheduleEntry, lastRead: string | null): string | null {
  if (schedule.mode === "one_off") return lastRead !== null && lastRead >= schedule.startDate ? null : schedule.startDate;
  const next = lastRead ? addDays(lastRead, schedule.everyDays) : schedule.startDate;
  const dueDate = next > schedule.startDate ? next : schedule.startDate;
  return schedule.mode === "repeating" && schedule.endDate !== null && dueDate > schedule.endDate ? null : dueDate;
}

/** The installed bulk and master meters whose DMA has a schedule, with when each is due as of `asOf` (default today, UTC). */
export async function bulkSchedule(tx: Transaction, asOf: string = new Date().toISOString().slice(0, 10)): Promise<BulkDue[]> {
  const schedules = (await readSetting(tx, meteringBulkSetting)).value.schedules;
  if (!schedules.length) return [];
  const rows = await tx
    .select({ id: meter.id, serial: meter.serial, kind: meter.kind, dmaId: meter.dmaId, servicePointId: installation.servicePointId })
    .from(meter)
    .innerJoin(installation, and(eq(installation.organizationId, meter.organizationId), eq(installation.meterId, meter.id), isNull(installation.removedAt)))
    .where(and(inArray(meter.kind, ["bulk", "master"]), inArray(meter.dmaId, schedules.map((s) => s.dmaId))));
  const { timeZone } = (await readSetting(tx, regionalSetting)).value;
  const out: BulkDue[] = [];
  for (const r of rows) {
    const schedule = schedules.find((s) => s.dmaId === r.dmaId);
    if (!schedule || !r.dmaId || r.kind === "customer") continue;
    const last = await latestActualReading(tx, { meterId: r.id });
    // Without jobs the reading's date stays the UTC one, as before jobs existed.
    const lastRead = last ? (schedule.mode === "off" ? last.readAt.toISOString().slice(0, 10) : todayIn(timeZone, last.readAt)) : null;
    const dueDate = dueDateOf(schedule, lastRead);
    if (!dueDate) continue;
    out.push({ meterId: r.id, serial: r.serial, kind: r.kind, dmaId: r.dmaId, servicePointId: r.servicePointId, lastReadAt: last?.readAt ?? null, dueDate, due: dueDate <= asOf, mode: schedule.mode });
  }
  return out.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.serial.localeCompare(b.serial));
}
