import type { Transaction } from "@flowless/db";
import { serviceRequest } from "@flowless/db/schema/collections";
import { type ExclusionReason, type ServiceRequestKind, type ServiceRequestResult } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";
import { systemEnv, type ActionEnv, type UserActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { defineSetting } from "../../kernel/config-store";
import { defineConsumer } from "../../kernel/events";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { notify } from "../../kernel/notification-store";
import { isUniqueViolation } from "../../kernel/pg-errors";
import { organizationCurrencyOf } from "../../kernel/report-run";
import type { WorkRegistry } from "../../kernel/work";
import { accountContacts, servicePointsOf, type ServiceJobCompletion, type ServiceJobDecision, type Viewer } from "../accounts";
import { overdueArrears, postOneOffCharge, recordFieldDisconnection, recordFieldReconnection } from "../billing";
import { raiseWorkOrder, workOrderStatusChanged } from "../work-orders";
import { todayOf } from "./common";
import type { DisconnectionEntry } from "./disconnection";
import { goodStandingByAccount } from "./commitments";
import { exclusionsFor, type Exclusion } from "./exclusions";
import { includeImportedSetting } from "./settings";
import { getTask, isOpen, moveTask } from "./tasks";

/*
 * Disconnection and reconnection requests (D-03). A request is the link between Collections' decision and what
 * the field or the office did about it:
 *  - `work_order` mode: a job raised through Work Orders' published `raiseWorkOrder` (one per account and open
 *    disconnection task, id derived from the task so a repeat finds the same job). When the job completes,
 *    Accounts asks `serviceJobGuard` below whether to apply it.
 *  - `office` mode: with Work Orders off (or when the office acts itself) the office confirms with a reason and
 *    Accounts' `disconnect_service` / `reconnect_service` command runs at once.
 * Exclusions (commitment in good standing, open dispute, pending claim, open reading disagreement) and arrears are
 * re-derived at raise time and again at completion; a payment or commitment that arrived in between holds the
 * disconnection instead of applying it, with an exception for the office when the crew has already cut the supply.
 */

export const derivedId = (seed: string) => {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export const reconnectionSettingSchema = z.object({
  /** A reconnection fee as a Billing charge. Off by default; Billing's one-off charge interface is not published yet, so an enabled fee raises an exception for the office. */
  fee: z
    .object({
      enabled: z.boolean().default(false),
      chargeItemCode: z.string().trim().min(1).max(60).nullable().default(null),
      /** The Tariffs invoice type the fee's invoice is numbered under (a stored value without it reads as null). */
      invoiceTypeCode: z.string().trim().min(1).max(60).nullable().default(null),
    })
    .default({ enabled: false, chargeItemCode: null, invoiceTypeCode: null }),
});
export const reconnectionSetting = defineSetting({
  key: "collections.reconnection",
  module: "collections",
  label: "Reconnection",
  description: "Whether a reconnection carries a fee (a Billing charge item by code). Off by default.",
  schema: reconnectionSettingSchema,
  default: reconnectionSettingSchema.parse({}),
});

export type RequestRow = typeof serviceRequest.$inferSelect;

const refuse = (message: string, code: TRPCError["code"] = "PRECONDITION_FAILED") => new TRPCError({ code, message });

/** Overdue today (native, or with imported when the organization chose so). */
export async function stillOwing(tx: Transaction, accountId: string, asOf: string): Promise<boolean> {
  const includeImported = (await readSetting(tx, includeImportedSetting)).value.enabled;
  const [row] = await overdueArrears(tx, { asOf, accountIds: [accountId], limit: 1 });
  if (!row) return false;
  return row.nativeOverdue > 0n || (includeImported && row.importedBalance > 0n);
}

export interface HoldCheck {
  owing: boolean;
  exclusions: Exclusion[];
}

export async function holdCheck(tx: Transaction, accountId: string): Promise<HoldCheck> {
  const today = await todayOf(tx);
  return { owing: await stillOwing(tx, accountId, today), exclusions: (await exclusionsFor(tx, [accountId], today)).get(accountId) ?? [] };
}

const holdMessage = (h: HoldCheck) => (h.exclusions.length ? h.exclusions.map((e) => e.detail).join("; ") : "The arrears have been paid");

async function findOpen(tx: Transaction, accountId: string, kind: ServiceRequestKind): Promise<RequestRow | undefined> {
  const [row] = await tx.select().from(serviceRequest).where(and(eq(serviceRequest.accountId, accountId), eq(serviceRequest.kind, kind), isNull(serviceRequest.closedAt)));
  return row;
}

async function closeRequest(tx: Transaction, id: string, result: ServiceRequestResult, note: string | null) {
  await tx.update(serviceRequest).set({ closedAt: new Date(), result, resultNote: note }).where(and(eq(serviceRequest.id, id), isNull(serviceRequest.closedAt)));
}

async function insertRequest(env: UserActionEnv, values: Omit<typeof serviceRequest.$inferInsert, "organizationId" | "requestedByUserId">): Promise<RequestRow> {
  try {
    const [row] = await env.tx.transaction((sp) => sp.insert(serviceRequest).values({ organizationId: env.organizationId, requestedByUserId: env.actor.userId, ...values }).returning());
    return row!;
  } catch (error) {
    if (isUniqueViolation(error)) throw refuse("There is already an open request for this account", "CONFLICT");
    throw error;
  }
}

/** A short note on the task; a closed task is final and a note on it is skipped. */
async function noteTask(env: ActionEnv, taskId: string | null, note: string) {
  if (!taskId) return;
  try {
    await moveTask(env, taskId, { kind: "noted", note });
  } catch (error) {
    if (!(error instanceof TRPCError) || error.code !== "PRECONDITION_FAILED") throw error;
  }
}

async function closeTask(env: ActionEnv, taskId: string | null, kind: "completed" | "cancelled", outcome: "disconnected" | "cleared" | "paid", note: string) {
  if (!taskId) return;
  try {
    await moveTask(env, taskId, { kind, outcome, note });
  } catch (error) {
    if (!(error instanceof TRPCError) || error.code !== "PRECONDITION_FAILED") throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Raising disconnections

export interface RaiseItem {
  taskId: string;
  status: "raised" | "already_raised" | "excluded" | "not_on_list" | "no_service_point";
  workOrderId?: string;
  workOrderCode?: string;
  reasons?: { reason: ExclusionReason; detail: string }[];
}

/** Raises a disconnection job for each selected task (D-03), skipping and saying why for those that may not be. */
export async function raiseDisconnectionJobs(env: UserActionEnv, work: WorkRegistry, input: { taskIds: string[]; assigneeId?: string | null | undefined; dueAt?: Date | undefined }): Promise<RaiseItem[]> {
  const out: RaiseItem[] = [];
  for (const taskId of [...new Set(input.taskIds)]) {
    const task = await getTask(env.tx, taskId, true);
    if (task.action !== "disconnection_list" || !isOpen(task.status)) {
      out.push({ taskId, status: "not_on_list" });
      continue;
    }
    const existing = await findOpen(env.tx, task.accountId, "disconnection");
    if (existing) {
      out.push({ taskId, status: "already_raised", ...(existing.workOrderId ? { workOrderId: existing.workOrderId } : {}), ...(existing.workOrderCode ? { workOrderCode: existing.workOrderCode } : {}) });
      continue;
    }
    const hold = await holdCheck(env.tx, task.accountId);
    if (hold.exclusions.length || !hold.owing) {
      out.push({ taskId, status: "excluded", reasons: hold.exclusions.length ? hold.exclusions : [] });
      if (!hold.exclusions.length) await closeTask(env, taskId, "cancelled", "cleared", "The arrears have been paid; nothing to disconnect");
      continue;
    }
    const [point] = await servicePointsOf(env.tx, task.accountId);
    if (!point) {
      out.push({ taskId, status: "no_service_point" });
      continue;
    }
    const refs = await accountContacts(env.tx, [task.accountId]);
    const label = refs.get(task.accountId)?.number ?? task.accountId;
    // The job id is derived from the task, so a repeat (even after a crash between the steps) finds the same job.
    const job = await raiseWorkOrder(env, work, {
      id: derivedId(`disconnection-job:${task.id}:${(await env.tx.select({ id: serviceRequest.id }).from(serviceRequest).where(eq(serviceRequest.taskId, task.id))).length}`),
      kind: "disconnection",
      title: `Disconnect account ${label}`,
      description: `Overdue ${task.daysOverdue} days (collections stage ${task.stageName}).`,
      assetId: point.servicePointId,
      source: "Collections",
      assigneeId: input.assigneeId ?? null,
      areaId: point.areaId,
      routeId: point.routeId,
      ...(input.dueAt ? { dueAt: input.dueAt } : {}),
    });
    await insertRequest(env, { kind: "disconnection", mode: "work_order", accountId: task.accountId, taskId: task.id, workOrderId: job.id, workOrderCode: job.code });
    await env.audit({ action: "collections.disconnection_raise", subjectType: "collections_task", subjectId: task.id, after: { accountId: task.accountId, workOrderId: job.id, workOrderCode: job.code } });
    await noteTask(env, task.id, `Disconnection job ${job.code} raised`);
    out.push({ taskId, status: "raised", workOrderId: job.id, workOrderCode: job.code });
  }
  return out;
}

/** The office confirms a disconnection itself (Work Orders off, or the crew is not needed): Accounts' command runs now. */
export async function recordManualDisconnection(env: UserActionEnv, viewer: Viewer, input: { taskId: string; reason: string; id?: string | undefined; dial?: number | undefined; rollover?: boolean | undefined }) {
  const task = await getTask(env.tx, input.taskId, true);
  if (task.action !== "disconnection_list" || !isOpen(task.status)) throw refuse("That task is not an open entry on the disconnection list");
  const open = await findOpen(env.tx, task.accountId, "disconnection");
  if (open) throw refuse(`A disconnection job (${open.workOrderCode ?? "office"}) is already open for this account`, "CONFLICT");
  const hold = await holdCheck(env.tx, task.accountId);
  if (hold.exclusions.length || !hold.owing) throw refuse(`This account may not be disconnected: ${holdMessage(hold)}`);
  const commandId = input.id ?? derivedId(`office-disconnection:${task.id}`);
  const request = await insertRequest(env, { kind: "disconnection", mode: "office", accountId: task.accountId, taskId: task.id, reason: input.reason });
  // Billing is always licensed with Collections: the final dial, the final bill (or the pending item) and the status are one step (B-12).
  const result = await recordFieldDisconnection(env, viewer, {
    id: commandId,
    accountId: task.accountId,
    ...(input.dial !== undefined ? { dial: input.dial } : {}),
    ...(input.rollover !== undefined ? { rollover: input.rollover } : {}),
    occurredAt: new Date(),
    reason: input.reason,
    reasonCode: "office_disconnection",
  });
  await closeRequest(env.tx, request.id, "executed", null);
  await closeTask(env, task.id, "completed", "disconnected", `Disconnected by the office: ${input.reason}`);
  await env.audit({ action: "collections.disconnection_record", subjectType: "collections_task", subjectId: task.id, after: { accountId: task.accountId, reason: input.reason } });
  await sendNotice(env.tx, env.organizationId, task.accountId, "collections.disconnection_executed", `collections:disconnected:${request.id}`);
  return { requestId: request.id, finalBill: result.outcome, pendingFinalBillId: result.pending?.id ?? null, finalBillDocumentId: result.finalBillDocumentId };
}

// ---------------------------------------------------------------------------------------------------------------
// Reconnection

/** A reconnection is allowed once the arrears are paid or a commitment is in good standing. */
async function reconnectionProblem(tx: Transaction, accountId: string): Promise<string | null> {
  const today = await todayOf(tx);
  if (!(await stillOwing(tx, accountId, today))) return null;
  if ((await goodStandingByAccount(tx, [accountId], today)).has(accountId)) return null;
  return "The account still has overdue arrears and no commitment in good standing";
}

export async function raiseReconnectionJob(env: UserActionEnv, work: WorkRegistry, input: { accountId: string; note?: string | undefined; assigneeId?: string | null | undefined }) {
  const problem = await reconnectionProblem(env.tx, input.accountId);
  if (problem) throw refuse(problem);
  const existing = await findOpen(env.tx, input.accountId, "reconnection");
  if (existing) return { requestId: existing.id, workOrderId: existing.workOrderId, workOrderCode: existing.workOrderCode, replayed: true };
  const [point] = await servicePointsOf(env.tx, input.accountId);
  if (!point) throw refuse("The account has no service point to reconnect");
  const refs = await accountContacts(env.tx, [input.accountId]);
  const job = await raiseWorkOrder(env, work, {
    id: derivedId(`reconnection-job:${input.accountId}:${(await env.tx.select({ id: serviceRequest.id }).from(serviceRequest).where(and(eq(serviceRequest.accountId, input.accountId), eq(serviceRequest.kind, "reconnection")))).length}`),
    kind: "reconnection",
    title: `Reconnect account ${refs.get(input.accountId)?.number ?? input.accountId}`,
    description: input.note ?? "",
    assetId: point.servicePointId,
    source: "Collections",
    assigneeId: input.assigneeId ?? null,
    areaId: point.areaId,
    routeId: point.routeId,
  });
  const request = await insertRequest(env, { kind: "reconnection", mode: "work_order", accountId: input.accountId, workOrderId: job.id, workOrderCode: job.code });
  await env.audit({ action: "collections.reconnection_raise", subjectType: "account", subjectId: input.accountId, after: { workOrderId: job.id, workOrderCode: job.code } });
  return { requestId: request.id, workOrderId: job.id, workOrderCode: job.code, replayed: false };
}

export async function recordManualReconnection(env: UserActionEnv, viewer: Viewer, input: { accountId: string; reason: string; id?: string | undefined; dial?: number | undefined }) {
  const problem = await reconnectionProblem(env.tx, input.accountId);
  if (problem) throw refuse(problem);
  const open = await findOpen(env.tx, input.accountId, "reconnection");
  if (open) throw refuse(`A reconnection job (${open.workOrderCode ?? "office"}) is already open for this account`, "CONFLICT");
  const request = await insertRequest(env, { kind: "reconnection", mode: "office", accountId: input.accountId, reason: input.reason });
  const result = await recordFieldReconnection(env, viewer, { id: input.id ?? derivedId(`office-reconnection:${request.id}`), accountId: input.accountId, ...(input.dial !== undefined ? { dial: input.dial } : {}), reason: input.reason, reasonCode: "office_reconnection" });
  await closeRequest(env.tx, request.id, "executed", null);
  await afterReconnection(env.tx, env.organizationId, input.accountId, request.id, env.actor.userId);
  await env.audit({ action: "collections.reconnection_record", subjectType: "account", subjectId: input.accountId, after: { reason: input.reason } });
  return { requestId: request.id, account: result.account, movedBy: result.movedBy, supersededFinalBill: result.supersededFinalBill };
}

async function afterReconnection(tx: Transaction, organizationId: string, accountId: string, requestId: string, ownerUserId: string | null) {
  await sendNotice(tx, organizationId, accountId, "collections.reconnection_done", `collections:reconnected:${requestId}`);
  const fee = (await readSetting(tx, reconnectionSetting)).value.fee;
  if (fee.enabled) {
    // Charged through Billing's published one-off charge (N3), once per request (the document key is derived from it).
    let problem: string;
    if (!fee.chargeItemCode || !fee.invoiceTypeCode) {
      problem = "The reconnection fee is switched on without a charge item code and an invoice type code in collections.reconnection.";
    } else {
      try {
        const result = await tx.transaction((sp) =>
          postOneOffCharge(systemEnv(sp as unknown as Transaction, organizationId), {
            idempotencyKey: `reconnection_fee:${requestId}`,
            accountId,
            chargeItemCode: fee.chargeItemCode!,
            invoiceTypeCode: fee.invoiceTypeCode!,
            quantity: "1",
            pricing: { kind: "charge_item_price" },
            description: "Reconnection fee",
            source: { reconnectionRequestId: requestId },
          }),
        );
        if (result.outcome === "posted") return;
        problem = result.message;
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error);
      }
    }
    await raiseException(tx, organizationId, {
      type: "DISCONNECTION_NOT_EXECUTED",
      source: "collections",
      title: "A reconnection fee is due but could not be charged",
      detail: `The reconnection fee${fee.chargeItemCode ? ` (${fee.chargeItemCode})` : ""} is switched on but was not charged: ${problem} Charge it by hand.`,
      subject: { kind: "account", ref: accountId },
      ...(ownerUserId ? { ownerUserId } : {}),
      dedupeKey: `reconnection_fee:${requestId}`,
    });
  }
}

/** The customer is told by SMS (kernel notify; nothing happens while Communications is unlicensed). */
async function sendNotice(tx: Transaction, organizationId: string, accountId: string, template: string, dedupeKey: string) {
  const contact = (await accountContacts(tx, [accountId])).get(accountId);
  if (!contact?.phone) return;
  const currency = await organizationCurrencyOf(tx);
  await notify(tx, organizationId, {
    to: { phone: contact.phone },
    channels: ["sms"],
    topic: template,
    template,
    title: template === "collections.reconnection_done" ? "Supply reconnected" : "Supply disconnected",
    data: { name: contact.customerName, accountNumber: contact.number, currency },
    dedupeKey,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Completion: the guard Accounts asks, and the cancelled-job consumer

async function guardDisconnection(tx: Transaction, organizationId: string, c: ServiceJobCompletion, request: RequestRow): Promise<ServiceJobDecision> {
  const env = systemEnv(tx, organizationId);
  const owner = request.requestedByUserId;
  if (!c.executed) {
    await closeRequest(tx, request.id, "not_executed", "The crew did not disconnect");
    await noteTask(env, request.taskId, `Job ${c.workOrderCode} finished without disconnecting (access refused or customer paid); the task stays open`);
    await raiseException(tx, organizationId, {
      type: "DISCONNECTION_NOT_EXECUTED",
      source: "collections",
      title: `Job ${c.workOrderCode} did not disconnect the account`,
      detail: "The crew finished the job without cutting the supply. Decide whether to raise it again.",
      subject: { kind: "work_order", ref: c.workOrderId },
      ownerUserId: owner,
      dedupeKey: `disconnection_not_executed:${c.workOrderId}`,
    });
    return { proceed: false, reason: "not executed" };
  }
  const hold = await holdCheck(tx, c.accountId);
  if (hold.exclusions.length || !hold.owing) {
    const why = holdMessage(hold);
    await closeRequest(tx, request.id, "held", why);
    if (!hold.exclusions.length) await closeTask(env, request.taskId, "cancelled", "cleared", "The arrears were paid before the disconnection was applied");
    else await noteTask(env, request.taskId, `Disconnection held: ${why}`);
    await raiseException(tx, organizationId, {
      type: "DISCONNECTION_NOT_EXECUTED",
      source: "collections",
      title: `Job ${c.workOrderCode} was completed but the disconnection was held`,
      detail: `${why}. The account stays connected in the records; if the supply was cut in the field, raise a reconnection.`,
      subject: { kind: "work_order", ref: c.workOrderId },
      ownerUserId: owner,
      dedupeKey: `disconnection_held:${c.workOrderId}`,
    });
    return { proceed: false, reason: why };
  }
  await closeRequest(tx, request.id, "executed", null);
  await closeTask(env, request.taskId, "completed", "disconnected", `Disconnected by job ${c.workOrderCode}`);
  await sendNotice(tx, organizationId, c.accountId, "collections.disconnection_executed", `collections:disconnected:${request.id}`);
  return { proceed: true };
}

/** Registered on Accounts' port: remembers its decision per work order, so a replay never decides again. */
export async function serviceJobGuard(tx: Transaction, c: ServiceJobCompletion): Promise<ServiceJobDecision> {
  const [request] = await tx.select().from(serviceRequest).where(eq(serviceRequest.workOrderId, c.workOrderId));
  if (!request) return { proceed: true };
  if (request.closedAt) return request.result === "executed" ? { proceed: true } : { proceed: false, reason: request.result ?? "closed" };
  const organizationId = request.organizationId;
  if (c.kind === "disconnect") return guardDisconnection(tx, organizationId, c, request);
  if (!c.executed) {
    await closeRequest(tx, request.id, "not_executed", "The crew did not reconnect");
    return { proceed: false, reason: "not executed" };
  }
  await closeRequest(tx, request.id, "executed", null);
  await afterReconnection(tx, organizationId, c.accountId, request.id, request.requestedByUserId);
  await resolveByDedupeKey(tx, `disconnection_held:${c.workOrderId}`, "Reconnected");
  return { proceed: true };
}

/** A cancelled job frees the account for a new request. Idempotent. */
export const closeRequestOnCancel = defineConsumer({
  name: "collections.close_request_on_job_cancel",
  module: "collections",
  event: workOrderStatusChanged,
  async handle(ctx, e) {
    if (e.to !== "cancelled") return;
    const [request] = await ctx.tx.select().from(serviceRequest).where(and(eq(serviceRequest.workOrderId, e.workOrderId), isNull(serviceRequest.closedAt)));
    if (!request) return;
    await closeRequest(ctx.tx, request.id, "cancelled", `Job ${e.code} was cancelled`);
    await noteTask(systemEnv(ctx.tx, ctx.organizationId), request.taskId, `Disconnection job ${e.code} was cancelled`);
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Reads and the printable export

export async function listRequests(tx: Transaction, f: { open?: boolean | undefined; kind?: ServiceRequestKind | undefined; accountId?: string | undefined; limit: number }) {
  return tx
    .select()
    .from(serviceRequest)
    .where(and(f.open ? isNull(serviceRequest.closedAt) : undefined, f.kind ? eq(serviceRequest.kind, f.kind) : undefined, f.accountId ? eq(serviceRequest.accountId, f.accountId) : undefined))
    .orderBy(desc(serviceRequest.createdAt))
    .limit(f.limit);
}

const csvCell = (value: unknown) => {
  let s = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The disconnection list as CSV for printing (D-01: list printing remains an export), eligible first, then excluded with reasons. */
export function disconnectionCsv(list: { eligible: DisconnectionEntry[]; excluded: (DisconnectionEntry & { reasons: { detail: string }[] })[] }, currencyDigits = 2): string {
  const head = ["Status", "Account", "Customer", "Stage", "Overdue", "Days overdue", "Oldest due", "Reasons"];
  const money = (v: unknown) => (typeof v === "bigint" ? (Number(v) / 10 ** currencyDigits).toFixed(currencyDigits) : String(v ?? ""));
  const line = (status: string, e: DisconnectionEntry, reasons: string) => [status, e.accountNumber, e.customerName, e.stageKey, money(e.overdueAmount), e.daysOverdue, e.oldestDueOn, reasons].map(csvCell).join(",");
  return [
    head.join(","),
    ...list.eligible.map((e) => line("eligible", e, "")),
    ...list.excluded.map((e) => line("excluded", e, e.reasons.map((r) => r.detail).join("; "))),
  ].join("\r\n");
}

