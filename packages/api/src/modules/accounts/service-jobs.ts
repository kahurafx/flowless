import type { Transaction } from "@flowless/db";
import { TRPCError } from "@trpc/server";
import { createHash } from "node:crypto";
import { systemEnv, type ActionEnv } from "../../kernel/action-env";
import { defineConsumer } from "../../kernel/events";
import { raiseException } from "../../kernel/exception-store";
import { definePort } from "../../kernel/port-registry";
import { disconnectionCompleted, reconnectionCompleted, type WorkOrderCompleted } from "../work-orders";
import { servicePointOf } from "./billing-reads";
import { runCommand } from "./commands";
import { lockAccount } from "./service";

/*
 * Disconnection and reconnection from the field (D-03, W-01, W-03, C-03). A completed disconnection or
 * reconnection job applies Accounts' own `disconnect_service` / `reconnect_service` command as the technician who
 * did it (source `system`), with an id derived from the work order and a reason derived from its code, so a replay
 * returns the first result and never re-decides anything.
 *
 * Whether to apply is not Accounts' knowledge: a payment, a commitment or a dispute that arrived while the crew
 * was out may mean the supply must not be cut. Collections registers a guard on the port below (while it is
 * licensed); with none registered the job simply applies. The guard is asked first and is itself idempotent (it
 * remembers its decision per job), so a replay long after the event gets the same answer.
 *
 * The job's outcome decides what happened in the field: `done` = carried out; `partial` / `no_fault` = it was not
 * (access refused, customer paid on site), and nothing is applied. What cannot be applied becomes a visible
 * exception with an owner instead of a failed event.
 */

export type ServiceJobKind = "disconnect" | "reconnect";

export interface ServiceJobCompletion {
  kind: ServiceJobKind;
  accountId: string;
  workOrderId: string;
  workOrderCode: string;
  /** The field did what was asked (job outcome done). */
  executed: boolean;
  completedByUserId: string | null;
}

export type ServiceJobDecision = { proceed: true } | { proceed: false; reason: string };

/** Collections answers; it records the job's result as it decides. Idempotent per work order. */
export type ServiceJobGuard = (tx: Transaction, completion: ServiceJobCompletion) => Promise<ServiceJobDecision>;
const serviceJobGuard = definePort<ServiceJobGuard>();
export const registerServiceJobGuard = serviceJobGuard.register;

/**
 * What an applier is given: the completion plus everything needed to apply it. `eventId` is the id of the Accounts
 * command (derived from the work order), so a module that applies instead of Accounts uses it as its own event id and
 * Accounts' replay protection, Collections' request closing and every retry keep working.
 */
export interface ServiceJobApplication extends ServiceJobCompletion {
  eventId: string;
  servicePointId: string;
  reason: string;
  reasonCode: string;
  /** The job's completion data (the kind's capture), unparsed: the applier reads what it needs. */
  capture: unknown;
  occurredAt: Date;
  /** False for an event published before the completion time was carried: its time is not known, so an applier must not date records by it. */
  dated: boolean;
}

/**
 * Billing (while licensed) applies a completed job itself: the final dial, the final bill and the status command as
 * one. It runs only after the guard allowed the job and replaces Accounts' own status command, so exactly one actor
 * applies it. It must run `disconnect_service` / `reconnect_service` with `eventId` itself (the physical truth is
 * never held back by Billing). With none registered Accounts applies the command (N5).
 */
export type ServiceJobApplier = (env: ActionEnv, application: ServiceJobApplication) => Promise<void>;
const serviceJobApplier = definePort<ServiceJobApplier>();
export const registerServiceJobApplier = serviceJobApplier.register;

/** The reason code on the command, which downstream consumers (Inventory's meter removal) recognise. */
export const WORK_ORDER_DISCONNECTION = "work_order_disconnection";
export const WORK_ORDER_RECONNECTION = "work_order_reconnection";

const derivedId = (seed: string) => {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

async function notApplied(tx: Transaction, organizationId: string, job: WorkOrderCompleted, detail: string) {
  await raiseException(tx, organizationId, {
    type: "SERVICE_JOB_NOT_APPLIED",
    source: "accounts",
    title: `Job ${job.code} could not change the account's service`,
    detail,
    subject: { kind: "work_order", ref: job.workOrderId },
    ...(job.areaId ? { areaId: job.areaId } : {}),
    ...(job.routeId ? { routeId: job.routeId } : {}),
    ...(job.completedByUserId ? { ownerUserId: job.completedByUserId } : {}),
    dedupeKey: `service_job:${job.workOrderId}`,
  });
}

async function apply(ctx: { tx: Transaction; organizationId: string }, job: WorkOrderCompleted, kind: ServiceJobKind) {
  const { tx, organizationId } = ctx;
  if (job.assetModule !== "accounts" || !job.assetId) return notApplied(tx, organizationId, job, "The job has no service point");
  const sp = await servicePointOf(tx, job.assetId);
  if (!sp) return notApplied(tx, organizationId, job, "The job's service point no longer exists");
  const executed = !job.outcome || job.outcome === "done";

  const guard = await serviceJobGuard.resolve(tx);
  const decision: ServiceJobDecision = guard
    ? await guard(tx, { kind, accountId: sp.accountId, workOrderId: job.workOrderId, workOrderCode: job.code, executed, completedByUserId: job.completedByUserId })
    : { proceed: true };
  if (!executed || !decision.proceed) return;

  const servicePointId = job.assetId;
  const applier = await serviceJobApplier.resolve(tx);
  const eventId = derivedId(`service-job:${job.workOrderId}`);
  const reason = `${kind === "disconnect" ? "Disconnection" : "Reconnection"} work order ${job.code}`;
  const reasonCode = kind === "disconnect" ? WORK_ORDER_DISCONNECTION : WORK_ORDER_RECONNECTION;
  const base = systemEnv(tx, organizationId);
  const env: ActionEnv = { ...base, actor: { userId: job.completedByUserId } };
  try {
    await tx.transaction(async (sp2) => {
      const inner: ActionEnv = { ...env, tx: sp2 as Transaction };
      const sub = systemEnv(sp2 as Transaction, organizationId);
      inner.audit = sub.audit;
      inner.publish = sub.publish;
      if (applier) {
        await applier(inner, {
          kind,
          accountId: sp.accountId,
          workOrderId: job.workOrderId,
          workOrderCode: job.code,
          executed,
          completedByUserId: job.completedByUserId,
          eventId,
          servicePointId,
          reason,
          reasonCode,
          capture: job.capture,
          occurredAt: job.completedAt ? new Date(job.completedAt) : new Date(),
          dated: !!job.completedAt,
        });
        return;
      }
      await runCommand(inner, null, { id: eventId, accountId: sp.accountId, kind: kind === "disconnect" ? "disconnect_service" : "reconnect_service", reason, reasonCode });
    });
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    // Already in the wanted state (an office action got there first): nothing to do.
    const row = await lockAccount(tx, null, sp.accountId);
    if (error.code === "PRECONDITION_FAILED" && row.serviceStatus === (kind === "disconnect" ? "DISCONNECTED" : "CONNECTED")) return;
    await notApplied(tx, organizationId, job, error.message);
  }
}

export const disconnectFromJob = defineConsumer({
  name: "accounts.disconnect_from_job",
  module: "accounts",
  event: disconnectionCompleted,
  handle: (ctx, job) => apply(ctx, job, "disconnect"),
});

export const reconnectFromJob = defineConsumer({
  name: "accounts.reconnect_from_job",
  module: "accounts",
  event: reconnectionCompleted,
  handle: (ctx, job) => apply(ctx, job, "reconnect"),
});
