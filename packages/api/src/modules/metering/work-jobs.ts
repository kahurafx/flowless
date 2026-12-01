import type { Transaction } from "@flowless/db";
import { TRPCError } from "@trpc/server";
import { systemEnv, type ActionEnv } from "../../kernel/action-env";
import { defineConsumer } from "../../kernel/events";
import { raiseException } from "../../kernel/exception-store";
import { meterChangeCapture, meterChangeCompleted, meterInstallationCapture, meterInstallationCompleted, type WorkOrderCompleted } from "../work-orders";
import { recheckActivation, servicePointOf } from "../accounts";
import { installMeter, removeMeter, replaceMeter } from "./installations";
import { installedMeters, meterBySerial } from "./installed";
import { jobPhotos, jobReadingId } from "./job-readings";
import { derivedId } from "./outcomes";

/*
 * Meter installation and meter change jobs (W-01, W-03, I-02). A completed job of either kind is applied to the
 * meter register here, as the system, with ids derived from the work order so a replay changes nothing. The job's
 * asset is the service point (Accounts resolves it). Whatever cannot be applied (an unknown serial, a service
 * point that already has a meter, a capture that does not parse) raises a METER_JOB_NOT_APPLIED exception for the
 * office instead of failing the event, because a retry would only fail the same way. Inventory records custody
 * from the same events; Metering knows nothing of Inventory.
 */

export async function notApplied(tx: Transaction, organizationId: string, job: WorkOrderCompleted, detail: string) {
  await raiseException(tx, organizationId, {
    type: "METER_JOB_NOT_APPLIED",
    source: "metering",
    title: `Meter job ${job.code} was not applied`,
    detail,
    subject: { kind: "work_order", ref: job.workOrderId },
    ...(job.areaId ? { areaId: job.areaId } : {}),
    ...(job.routeId ? { routeId: job.routeId } : {}),
    ...(job.completedByUserId ? { ownerUserId: job.completedByUserId } : {}),
    dedupeKey: `meter_job:${job.workOrderId}`,
  });
}

const messageOf = (error: unknown) => (error instanceof TRPCError ? error.message : null);

/** Runs `apply` in a savepoint so a refusal leaves the event's transaction intact. */
export async function attempt(tx: Transaction, organizationId: string, job: WorkOrderCompleted, apply: (sp: Transaction) => Promise<void>) {
  try {
    await tx.transaction((sp) => apply(sp as Transaction));
  } catch (error) {
    const message = messageOf(error);
    if (!message) throw error;
    await notApplied(tx, organizationId, job, message);
  }
}

async function recheck(tx: Transaction, organizationId: string, servicePointId: string) {
  const sp = await servicePointOf(tx, servicePointId);
  if (sp) await tx.transaction((s) => recheckActivation(s as Transaction, organizationId, sp.accountId));
}

export const installFromJob = defineConsumer({
  name: "metering.install_from_job",
  module: "metering",
  event: meterInstallationCompleted,
  async handle(ctx, job) {
    if (job.outcome && job.outcome !== "done") return;
    const capture = meterInstallationCapture.safeParse(job.capture);
    if (!capture.success || job.assetModule !== "accounts" || !job.assetId) return notApplied(ctx.tx, ctx.organizationId, job, "The job has no service point or no meter details to apply");
    const servicePointId = job.assetId;
    await attempt(ctx.tx, ctx.organizationId, job, async (sp) => {
      const found = await meterBySerial(sp, capture.data.serial);
      if (!found) throw new TRPCError({ code: "NOT_FOUND", message: `Meter ${capture.data.serial} is not in the meter register: register it, then install it` });
      // A replay of the event (or a second delivery after the office did it) finds the meter in place: nothing to do.
      if ((await installedMeters(sp, [servicePointId])).some((i) => i.meterId === found.meterId)) return;
      const at = new Date();
      const [photoFileId] = await jobPhotos(sp, job.workOrderId);
      await installMeter(systemEnv(sp, ctx.organizationId), {
        id: derivedId(`work_order:${job.workOrderId}:install`),
        meterId: found.meterId,
        servicePointId,
        installedAt: at,
        initialReading: { id: jobReadingId(job.workOrderId, "initial"), value: capture.data.initialReading, source: "technician", quality: "good", note: "Initial reading at installation", rolloverConfirmed: false, photoFileId },
      });
    });
    await recheck(ctx.tx, ctx.organizationId, servicePointId);
  },
});

export const changeFromJob = defineConsumer({
  name: "metering.change_from_job",
  module: "metering",
  event: meterChangeCompleted,
  async handle(ctx, job) {
    if (job.outcome && job.outcome !== "done") return;
    const capture = meterChangeCapture.safeParse(job.capture);
    if (!capture.success || job.assetModule !== "accounts" || !job.assetId) return notApplied(ctx.tx, ctx.organizationId, job, "The job has no service point or no meter details to apply");
    const servicePointId = job.assetId;
    await attempt(ctx.tx, ctx.organizationId, job, async (sp) => {
      const [oldMeter, newMeter] = [await meterBySerial(sp, capture.data.oldSerial), await meterBySerial(sp, capture.data.newSerial)];
      if (!oldMeter) throw new TRPCError({ code: "NOT_FOUND", message: `Meter ${capture.data.oldSerial} is not in the meter register` });
      if (!newMeter) throw new TRPCError({ code: "NOT_FOUND", message: `Meter ${capture.data.newSerial} is not in the meter register: register it, then change the meter` });
      if ((await installedMeters(sp, [servicePointId])).some((i) => i.meterId === newMeter.meterId)) return;
      // M-04: any photo on the job is evidence; the first is taken to show the old meter and the second, if any, the new one.
      const [oldPhoto, newPhoto = oldPhoto] = await jobPhotos(sp, job.workOrderId);
      const reading = (step: "final" | "initial", value: number, note: string) => ({ id: jobReadingId(job.workOrderId, step), value, source: "technician" as const, quality: "good" as const, note, rolloverConfirmed: false, photoFileId: step === "final" ? oldPhoto : newPhoto });
      await replaceMeter(systemEnv(sp, ctx.organizationId), {
        id: derivedId(`work_order:${job.workOrderId}:replace`),
        oldMeterId: oldMeter.meterId,
        newMeterId: newMeter.meterId,
        replacedAt: new Date(),
        reason: capture.data.reason,
        finalReading: reading("final", capture.data.finalReading, "Final reading at meter change"),
        initialReading: reading("initial", capture.data.initialReading, "Initial reading at meter change"),
      });
    });
    await recheck(ctx.tx, ctx.organizationId, servicePointId);
  },
});

/**
 * A disconnection that takes the meter off (I-03): closes the installation at the service point, once per
 * disconnection command (the id derives from it). Published for Inventory, which decides whether the organization
 * removes meters on disconnection. Returns false when no meter was installed there.
 */
export async function removeOnDisconnection(env: ActionEnv, input: { commandId: string; servicePointId: string; reason: string }): Promise<boolean> {
  const [installed] = await installedMeters(env.tx, [input.servicePointId]);
  if (!installed) return false;
  await removeMeter(env, { id: derivedId(`disconnection:${input.commandId}:${input.servicePointId}`), meterId: installed.meterId, removedAt: new Date(), to: "in_stock", reason: input.reason });
  return true;
}
