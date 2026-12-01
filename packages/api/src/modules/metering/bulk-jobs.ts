import { withTenant, type Database, type Transaction } from "@flowless/db";
import { startOfDayIn, todayIn, workLevel } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import { onBehalfEnv, systemEnv } from "../../kernel/action-env";
import { areasById } from "../../kernel/areas";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { defineConsumer } from "../../kernel/events";
import { openDedupeKeys, raiseException, resolveByDedupeKey, type RaiseException } from "../../kernel/exception-store";
import { regionalSetting } from "../../kernel/regional";
import type { WorkRegistry } from "../../kernel/work";
import { bulkReadingCapture, bulkReadingCompleted, jobCovers, jobSubject, raiseWorkOrder, staffCovering } from "../work-orders";
import { addDays, bulkSchedule, type BulkDue } from "./bulk";
import { meterOnPointAt } from "./installed";
import { jobPhotos, jobReadingId } from "./job-readings";
import { derivedId } from "./outcomes";
import { meteringBulkSetting, type BulkScheduleEntry } from "./policy-settings";
import { recordReading } from "./readings";
import { readingById } from "./reads";
import { attempt, notApplied } from "./work-jobs";

/*
 * Scheduled bulk meter reading jobs (M-12, W-01, W-02). For a DMA whose schedule has a task mode, the worker raises one
 * `bulk_reading` job per due meter, assigned to the schedule's assignee, in the name of whoever saved the setting in
 * force, due at the end of the day it is raised (organization time zone). Nothing is stored here: what is needed is
 * worked out on every pass, so the sweep is safe to run again at any rate.
 *
 *   The occurrence  is the newest date on the schedule's cadence (the meter's due date from `bulkSchedule`, then every
 *                   `everyDays`) up to today; a one-off has one, its start date. The job id derives from the meter and
 *                   that date, so an occurrence is raised once: cancelling its job, or closing it without a reading,
 *                   skips it, and a repeating schedule raises again on the next date of the cadence.
 *   No pile-up      while a `bulk_reading` job is open on the meter's service point no other is raised (Work Orders'
 *                   `jobCovers`); a missed reading goes overdue (W-02). Nor while a job finished `done` on or after the
 *                   occurrence, whose reading may still be on its way through the outbox.
 *   End date        nothing is raised after it.
 *   Failures        a job that cannot be raised is a BULK_READING_JOB_NOT_RAISED exception owned by whoever saved the
 *                   schedule: one per DMA for a schedule problem (Work Orders not licensed in full, no saver, no
 *                   assignee, an assignee who does not carry out jobs in the DMA), one per meter for a refused raise,
 *                   one for a pass that failed altogether. Each resolves on the first pass that no longer finds it.
 *
 * Work Orders is used only through its index; it knows nothing of meters or schedules.
 *
 * The result (`metering.record_from_bulk_job`): a bulk reading job finished `done` records the dial as a technician's
 * reading of the meter that was on the service point when the job was raised, read when the device finished the job (never
 * later than the server heard of it), with an id derived from the job. It is validated like any reading: a flagged one is
 * kept uncleared for review. Any other outcome records nothing. What cannot be applied (the meter was changed in between,
 * not a bulk or master meter, a dial the meter cannot show) is a METER_JOB_NOT_APPLIED exception.
 */

export const recordFromBulkJob = defineConsumer({
  name: "metering.record_from_bulk_job",
  module: "metering",
  event: bulkReadingCompleted,
  async handle(ctx, job) {
    if (job.outcome && job.outcome !== "done") return;
    const capture = bulkReadingCapture.safeParse(job.capture);
    const finished = job.occurredAt ?? job.completedAt;
    if (!capture.success || job.assetModule !== "accounts" || !job.assetId || !finished) return notApplied(ctx.tx, ctx.organizationId, job, "The job has no service point or no reading to record");
    const servicePointId = job.assetId;
    // A device clock running ahead must not date the reading after the server heard of it.
    const readAt = new Date(Math.min(Date.parse(finished), Date.parse(job.completedAt ?? finished)));
    await attempt(ctx.tx, ctx.organizationId, job, async (sp) => {
      const id = jobReadingId(job.workOrderId, "reading");
      if (await readingById(sp, id)) return; // already recorded: nothing to decide again
      const refuse = (message: string) => new TRPCError({ code: "PRECONDITION_FAILED", message });
      const raisedAt = (await jobSubject(sp, job.workOrderId))?.createdAt;
      const raisedFor = raisedAt ? await meterOnPointAt(sp, servicePointId, raisedAt) : null;
      const read = await meterOnPointAt(sp, servicePointId, readAt);
      if (!read) throw refuse("No meter was installed on the service point when it was read");
      if (read.kind === "customer") throw refuse(`${read.serial} is not a bulk or master meter: record the reading in Metering`);
      if (raisedFor && raisedFor.meterId !== read.meterId) {
        throw refuse(`The meter was changed after the job was raised (${raisedFor.serial} then, ${read.serial} when it was read): check which was read and record it in Metering`);
      }
      const system = systemEnv(sp, ctx.organizationId);
      const [photoFileId] = await jobPhotos(sp, job.workOrderId);
      await recordReading(
        { ...system, actor: { userId: job.completedByUserId } },
        { id, meterId: read.meterId, value: capture.data.dial, readAt, quality: "good", note: capture.data.notes, rolloverConfirmed: capture.data.rollover ?? false, photoFileId },
        { source: "technician" },
      );
    });
  },
});

const PREFIX = "bulk_job:";
const SWEEP_KEY = `${PREFIX}sweep`;

export const bulkJobId = (meterId: string, occurrence: string) => derivedId(`bulk_reading:${meterId}:${occurrence}`);

/** The occurrence a meter has a job for today, or null: not due yet, or a repeating schedule that has ended. */
export function occurrenceOn(due: Pick<BulkDue, "dueDate">, schedule: Pick<BulkScheduleEntry, "mode" | "everyDays" | "endDate">, today: string): string | null {
  if (schedule.mode === "off" || due.dueDate > today) return null;
  if (schedule.mode === "one_off") return due.dueDate;
  if (schedule.endDate !== null && today > schedule.endDate) return null;
  const days = (Date.parse(today) - Date.parse(due.dueDate)) / 86_400_000;
  return addDays(due.dueDate, days - (days % schedule.everyDays));
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function sweepOrganization(tx: Transaction, organizationId: string, work: WorkRegistry, now: Date): Promise<number> {
  const setting = await readSetting(tx, meteringBulkSetting, now);
  const { timeZone } = (await readSetting(tx, regionalSetting)).value;
  const today = todayIn(timeZone, now);
  const wants = new Map<string, RaiseException>();
  const author = setting.createdByUserId;
  let raised = 0;

  const due = setting.value.schedules.some((s) => s.mode !== "off") ? await bulkSchedule(tx, today) : [];
  const names = await areasById(tx, [...new Set(due.map((d) => d.dmaId))]);
  const full = workLevel(await loadEntitlements(tx)) === "full";
  const covering = new Map<string, string[]>();

  for (const meter of due) {
    const schedule = setting.value.schedules.find((s) => s.dmaId === meter.dmaId)!;
    const occurrence = occurrenceOn(meter, schedule, today);
    if (!occurrence) continue;
    const id = bulkJobId(meter.meterId, occurrence);
    if (await jobCovers(tx, { kind: "bulk_reading", assetId: meter.servicePointId, jobId: id, doneSince: occurrence, timeZone })) continue;

    const dma = names.get(meter.dmaId);
    const dmaName = dma?.name ?? "the DMA";
    const exception = (key: string, detail: string, subject: RaiseException["subject"], title: string) =>
      wants.set(key, {
        type: "BULK_READING_JOB_NOT_RAISED",
        source: "metering",
        title,
        detail,
        subject,
        ...(dma ? { areaId: dma.id } : {}),
        ownerUserId: author,
        dedupeKey: key,
      });

    const assignee = schedule.assigneeUserId;
    if (assignee && !covering.has(meter.dmaId)) covering.set(meter.dmaId, await staffCovering(tx, meter.dmaId));
    const problem = !full
      ? { code: "unlicensed", detail: "Work orders are not licensed for this organization, so no reading job can be raised. License Work orders, or switch the schedule's reading jobs off." }
      : !author
        ? { code: "no_author", detail: "It is not known who saved the bulk meter schedules, and a job is raised in that person's name. Change a schedule and save it." }
        : !assignee
          ? { code: "no_assignee", detail: "The schedule has nobody to assign the reading job to. Choose an assignee in the bulk meter schedules." }
          : !covering.get(meter.dmaId)!.includes(assignee)
            ? { code: "assignee_ineligible", detail: `The schedule's assignee cannot be given this job: they are no longer a member, do not carry out jobs, or their scope does not cover ${dmaName}. Choose another assignee or change their access.` }
            : null;
    if (problem) {
      exception(`${PREFIX}dma:${meter.dmaId}:${problem.code}`, problem.detail, { kind: "dma", ref: dmaName }, `Bulk reading jobs not raised: ${dmaName}`);
      continue;
    }

    try {
      // A savepoint: one refused raise leaves the others and the exception queue intact.
      await tx.transaction(async (sp) => {
        const job = await raiseWorkOrder(onBehalfEnv(sp as Transaction, organizationId, { userId: author!, label: "Bulk meter schedule" }), work, {
          id,
          kind: "bulk_reading",
          title: `Read ${meter.kind} meter ${meter.serial}`,
          description: `Scheduled reading of ${dmaName}, due ${occurrence}.`,
          assetId: meter.servicePointId,
          source: "Bulk meter schedule",
          assigneeId: assignee,
          areaId: meter.dmaId,
          dueAt: new Date(startOfDayIn(addDays(today, 1), timeZone).getTime() - 1000),
        });
        if (!job.replayed) raised += 1;
      });
    } catch (error) {
      exception(`${PREFIX}meter:${meter.meterId}`, `The reading job for ${meter.serial} (due ${occurrence}) could not be raised: ${messageOf(error)}`, { kind: "meter", ref: meter.serial }, `Bulk reading job not raised: ${meter.serial}`);
    }
  }

  const open = await openDedupeKeys(tx, PREFIX);
  for (const [key, input] of wants) {
    if (!open.has(key)) await raiseException(tx, organizationId, input); // raising again would count another occurrence every pass
  }
  for (const key of open) {
    if (!wants.has(key)) await resolveByDedupeKey(tx, key, "The condition no longer holds");
  }
  return raised;
}

/**
 * The worker's pass (once a minute beside the other sweeps) over every organization licensed for Metering that has bulk
 * meter schedules, each inside its own tenant. One organization's failure becomes its exception and does not stop the
 * others. Returns how many jobs were raised.
 */
export async function sweepBulkReadingJobs(db: Database, work: WorkRegistry, now: Date = new Date(), { batch = 100 }: { batch?: number } = {}): Promise<number> {
  let raised = 0;
  let after: string | null = null;
  for (;;) {
    const orgs: { organization_id: string }[] = await db.execute(sql`select * from metering.bulk_task_organizations(${after}::uuid, ${batch})`);
    for (const { organization_id: organizationId } of orgs) {
      try {
        raised += await withTenant(db, organizationId, (tx) => sweepOrganization(tx, organizationId, work, now));
      } catch (error) {
        await withTenant(db, organizationId, async (tx) => {
          if ((await openDedupeKeys(tx, SWEEP_KEY)).size) return; // already in the queue: raising again would count every pass
          const author = (await tx.execute<{ id: string | null }>(sql`select created_by_user_id as id from kernel.config_version where key = ${meteringBulkSetting.key} order by version desc limit 1`))[0]?.id;
          await raiseException(tx, organizationId, {
            type: "BULK_READING_JOB_NOT_RAISED",
            source: "metering",
            title: "Bulk reading jobs could not be checked",
            detail: messageOf(error),
            subject: { kind: "job", ref: meteringBulkSetting.key },
            ownerUserId: author ?? null,
            dedupeKey: SWEEP_KEY,
          });
        });
      }
    }
    if (orgs.length < batch) return raised;
    after = orgs[orgs.length - 1]!.organization_id;
  }
}
