import type { Transaction } from "@flowless/db";
import { serialUnit } from "@flowless/db/schema/inventory";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { systemEnv, type ActionEnv } from "../../kernel/action-env";
import { defineConsumer } from "../../kernel/events";
import { raiseException } from "../../kernel/exception-store";
import { recheckActivation, serviceStatusChanged, servicePointOf, servicePointsOf, WORK_ORDER_DISCONNECTION } from "../accounts";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { removeOnDisconnection } from "../metering";
import { consistencySetting } from "./consistency-settings";
import { installedAtServicePoints } from "./installed";
import { meterChangeCapture, meterChangeCompleted, meterInstallationCapture, meterInstallationCompleted, type WorkOrderCompleted } from "../work-orders";
import { currentOf, moveSerial } from "./serials";
import { normalizeSerial } from "./serial-machine";

/*
 * Meter custody from meter jobs (I-02, W-03). A completed meter installation or meter change job moves the
 * serials in the custody trail: the new meter is issued to the person who did the job when it was still in
 * the store, then installed against the service point (the job's asset, an opaque id); the old meter comes off
 * into that person's custody, then goes back to the store the job names, or is retired when faulty. Ids derive
 * from the work order, so a replay changes nothing. Whatever cannot be applied raises METER_JOB_NOT_APPLIED for
 * the office rather than failing the event. Metering installs the meter in its own register from the same event;
 * Inventory only records custody, and the nightly check (I-03) compares the two.
 */

const derivedId = (seed: string) => {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const refusal = (message: string) => new TRPCError({ code: "PRECONDITION_FAILED", message });

async function notApplied(tx: Transaction, organizationId: string, job: WorkOrderCompleted, detail: string) {
  await raiseException(tx, organizationId, {
    type: "METER_JOB_NOT_APPLIED",
    source: "inventory",
    title: `Meter custody for job ${job.code} was not recorded`,
    detail,
    subject: { kind: "work_order", ref: job.workOrderId },
    ...(job.areaId ? { areaId: job.areaId } : {}),
    ...(job.routeId ? { routeId: job.routeId } : {}),
    ...(job.completedByUserId ? { ownerUserId: job.completedByUserId } : {}),
    dedupeKey: `inventory_job:${job.workOrderId}`,
  });
}

async function attempt(tx: Transaction, organizationId: string, job: WorkOrderCompleted, apply: (env: ActionEnv) => Promise<void>) {
  try {
    await tx.transaction((sp) => apply(systemEnv(sp as Transaction, organizationId)));
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    await notApplied(tx, organizationId, job, error.message);
  }
}

async function unitOf(env: ActionEnv, serial: string) {
  const [unit] = await env.tx.select().from(serialUnit).where(eq(serialUnit.serial, normalizeSerial(serial)));
  if (!unit) throw new TRPCError({ code: "NOT_FOUND", message: `Meter ${normalizeSerial(serial)} is not in the inventory serial register: register it, then record the custody` });
  return unit;
}

/** Puts the unit on the service point: issue to the technician first when it is still in a store. Already installed there is done. */
async function installUnit(env: ActionEnv, job: WorkOrderCompleted, serial: string, servicePointId: string, step: string) {
  const unit = await unitOf(env, serial);
  const last = await currentOf(env.tx, unit.id);
  if (last?.toStatus === "installed") {
    if (last.reference === servicePointId) return;
    throw refusal(`Meter ${unit.serial} is recorded as installed at another service point: remove it there first`);
  }
  if (last?.toStatus === "in_store") {
    if (!job.completedByUserId) throw refusal(`Meter ${unit.serial} is in the store and the job has no technician to issue it to`);
    await moveSerial(env, { id: derivedId(`work_order:${job.workOrderId}:${step}:issue`), serial: unit.serial, kind: "issue", to: { holder: { kind: "user", id: job.completedByUserId } } });
  } else if (last?.toStatus !== "issued") {
    throw refusal(`Meter ${unit.serial} is ${last?.toStatus ?? "not registered"} and cannot be installed`);
  }
  await moveSerial(env, { id: derivedId(`work_order:${job.workOrderId}:${step}:install`), serial: unit.serial, kind: "install", reference: servicePointId });
}

async function recheck(tx: Transaction, organizationId: string, servicePointId: string) {
  const sp = await servicePointOf(tx, servicePointId);
  if (sp) await tx.transaction((s) => recheckActivation(s as Transaction, organizationId, sp.accountId));
}

export const custodyOnInstallation = defineConsumer({
  name: "inventory.custody_on_meter_installation",
  module: "inventory",
  event: meterInstallationCompleted,
  async handle(ctx, job) {
    if (job.outcome && job.outcome !== "done") return;
    const capture = meterInstallationCapture.safeParse(job.capture);
    if (!capture.success || job.assetModule !== "accounts" || !job.assetId) return notApplied(ctx.tx, ctx.organizationId, job, "The job has no service point or no meter serial to record");
    const servicePointId = job.assetId;
    await attempt(ctx.tx, ctx.organizationId, job, (env) => installUnit(env, job, capture.data.serial, servicePointId, "install"));
    await recheck(ctx.tx, ctx.organizationId, servicePointId);
  },
});

export const custodyOnChange = defineConsumer({
  name: "inventory.custody_on_meter_change",
  module: "inventory",
  event: meterChangeCompleted,
  async handle(ctx, job) {
    if (job.outcome && job.outcome !== "done") return;
    const capture = meterChangeCapture.safeParse(job.capture);
    if (!capture.success || job.assetModule !== "accounts" || !job.assetId) return notApplied(ctx.tx, ctx.organizationId, job, "The job has no service point or no meter serials to record");
    const servicePointId = job.assetId;
    const c = capture.data;
    await attempt(ctx.tx, ctx.organizationId, job, async (env) => {
      const old = await unitOf(env, c.oldSerial);
      const last = await currentOf(env.tx, old.id);
      if (last?.toStatus === "installed") {
        if (last.reference !== servicePointId) throw refusal(`Meter ${old.serial} is recorded as installed at another service point`);
        // Off the pole into the technician's custody (or straight to the store the job names).
        const to = job.completedByUserId ? { holder: { kind: "user" as const, id: job.completedByUserId } } : c.storeId ? { storeId: c.storeId } : null;
        if (!to) throw refusal(`Meter ${old.serial} came off and the job has no technician or store to hand it to`);
        await moveSerial(env, { id: derivedId(`work_order:${job.workOrderId}:old:remove`), serial: old.serial, kind: "remove", reference: servicePointId, to });
        if (c.oldMeter === "faulty") {
          await moveSerial(env, { id: derivedId(`work_order:${job.workOrderId}:old:retire`), serial: old.serial, kind: "retire", reason: `Faulty at meter change: ${c.reason}` });
        } else if (c.storeId && "holder" in to) {
          await moveSerial(env, { id: derivedId(`work_order:${job.workOrderId}:old:return`), serial: old.serial, kind: "return", to: { storeId: c.storeId } });
        }
      } else if (last?.toStatus !== "removed" && last?.toStatus !== "retired" && last?.toStatus !== "in_store") {
        throw refusal(`Meter ${old.serial} is ${last?.toStatus ?? "not registered"}: its removal cannot be recorded`);
      }
      await installUnit(env, job, c.newSerial, servicePointId, "new");
    });
    await recheck(ctx.tx, ctx.organizationId, servicePointId);
  },
});

/**
 * Disconnection takes the meter off (I-03), when the organization says so (`inventory.consistency`
 * `disconnectionRemovesMeter`): the unit comes off into the configured store, or the custody of the technician who
 * did the job, and Metering's installation is closed too, so the nightly check finds both registers agreeing.
 * Follows Accounts' service status event for a work order disconnection (so it only happens after Accounts applied
 * it, and not for a disconnection the office recorded without a visit). Ids derive from the command, so a replay
 * changes nothing; whatever cannot be done is a METER_JOB_NOT_APPLIED exception.
 */
export const removeMeterOnDisconnection = defineConsumer({
  name: "inventory.remove_meter_on_disconnection",
  module: "inventory",
  event: serviceStatusChanged,
  async handle(ctx, e) {
    if (e.to !== "DISCONNECTED" || e.reasonCode !== WORK_ORDER_DISCONNECTION) return;
    const setting = (await readSetting(ctx.tx, consistencySetting)).value;
    if (!setting.disconnectionRemovesMeter) return;
    const points = await servicePointsOf(ctx.tx, e.accountId);
    const installed = await installedAtServicePoints(ctx.tx, points.map((p) => p.servicePointId));
    const metering = (await loadEntitlements(ctx.tx)).includes("metering");
    for (const unit of installed) {
      try {
        await ctx.tx.transaction(async (sp) => {
          const env = systemEnv(sp as Transaction, ctx.organizationId);
          const to = setting.disconnectionStoreId ? { storeId: setting.disconnectionStoreId } : e.actorUserId ? { holder: { kind: "user" as const, id: e.actorUserId } } : null;
          if (!to) throw refusal(`Meter ${unit.serial} came off at disconnection and there is no store or technician to hand it to`);
          await moveSerial(env, { id: derivedId(`disconnection:${e.commandId}:${unit.serial}:remove`), serial: unit.serial, kind: "remove", reference: unit.servicePointId, to });
          if (metering) await removeOnDisconnection(env, { commandId: e.commandId, servicePointId: unit.servicePointId, reason: `Removed at disconnection (${e.reason})` });
        });
      } catch (error) {
        if (!(error instanceof TRPCError)) throw error;
        await raiseException(ctx.tx, ctx.organizationId, {
          type: "METER_JOB_NOT_APPLIED",
          source: "inventory",
          title: `Meter ${unit.serial} was not recorded as removed at disconnection`,
          detail: error.message,
          subject: { kind: "account", ref: e.accountId },
          ...(e.actorUserId ? { ownerUserId: e.actorUserId } : {}),
          dedupeKey: `inventory_disconnection:${e.commandId}:${unit.serial}`,
        });
      }
    }
  },
});
