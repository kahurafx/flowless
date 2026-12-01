import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { UserActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { regionalSetting } from "../../kernel/regional";
import { runStatusCommand, servicePointsOf, type Viewer } from "../accounts";
import { finalReadingId, meterInstalledAt, readingById, recordFinalReading } from "../metering";
import { chargeItemByCode } from "../tariffs";
import { billFinal, FinalBillBlocked, reconnect, type ReconnectCommand } from "./disconnections";
import { finalKey } from "./final";
import { closePending, openPending, pendingById, pendingForEvent, type PendingView } from "./final-queue";
import { decideFinalBill, finalBillSetting, type PendingReason } from "./final-timing";
import { documentByKey, lockAccount } from "./post";
import { periodOfInstant } from "./run-input";
import { todayOf, readingFactSchema } from "./usage";

/*
 * The field flow's way into Billing (B-12): a completed field disconnection is recorded, billed at once when the
 * `billing.finalBill` timing is `immediate` and nothing blocks it, and otherwise left in the "final bill pending"
 * queue with a visible exception. The supply status is the physical truth: Accounts' `disconnect_service` always runs
 * (same command id as the disconnection event), whatever the bill does.
 */

export const fieldDisconnectionInput = z.object({
  /** The disconnection event's id: the Accounts command id, the bill key (`final:<id>`) and the reading id derive from it. */
  id: z.uuid(),
  accountId: z.uuid(),
  servicePointId: z.uuid().optional(),
  dial: z.number().int().min(0).optional(),
  rollover: z.boolean().optional(),
  /** When the crew disconnected (and read) the meter. */
  occurredAt: z.date(),
  reason: z.string().trim().min(1, "Say why").max(500),
  reasonCode: z.string().trim().min(1).max(40).optional(),
  note: z.string().trim().max(2000).optional(),
  /** Tariffs charge item code of the turn-off fee. */
  turnOffFeeChargeItemCode: z.string().trim().min(1).max(60).optional(),
  readings: z.array(readingFactSchema).max(60).default([]),
  /** The disconnection job the dial was read on, when a job completed it (M-04: its photo goes on the final reading). */
  workOrderId: z.uuid().optional(),
});
export type FieldDisconnectionInput = z.input<typeof fieldDisconnectionInput>;

export type FieldDisconnectionResult = {
  outcome: "billed" | "baseline" | "pending";
  replayed: boolean;
  /** The pending item, when the final bill is waiting. */
  pending: PendingView | null;
  finalBillDocumentId: string | null;
  finalReadingId: string | null;
};

export async function recordFieldDisconnection(env: UserActionEnv, viewer: Viewer | null, raw: FieldDisconnectionInput): Promise<FieldDisconnectionResult> {
  const input = fieldDisconnectionInput.parse(raw);
  const { tx } = env;
  await lockAccount(tx, input.accountId);
  const status = (extra: { reason?: string; note?: string | undefined } = {}) =>
    runStatusCommand(env, viewer, { id: input.id, accountId: input.accountId, kind: "disconnect_service", reason: extra.reason ?? input.reason, reasonCode: input.reasonCode, note: input.note });

  // A retry of an event already recorded as pending changes nothing (Accounts replays its command).
  const earlier = await pendingForEvent(tx, input.id);
  if (earlier) {
    if (earlier.accountId !== input.accountId) throw new TRPCError({ code: "CONFLICT", message: "That disconnection event belongs to another account" });
    await status();
    return { outcome: "pending", replayed: true, pending: earlier, finalBillDocumentId: earlier.documentId, finalReadingId: earlier.readingId };
  }

  const finalSetting = (await readSetting(tx, finalBillSetting)).value;
  // The fee code the caller names, else the organization's (billing.finalBill turnOffFeeChargeItemCode).
  const feeCode = input.turnOffFeeChargeItemCode ?? finalSetting.turnOffFeeChargeItemCode ?? undefined;
  const feeItem = feeCode ? await chargeItemByCode(tx, env.organizationId, feeCode, await todayOf(tx)) : null;
  const feeMissing = !!feeCode && !feeItem;
  const billedBefore = !!(await documentByKey(tx, finalKey(input.id)));
  const timing = finalSetting.timing;
  // A final bill that already exists is a replay of the atomic path, whatever the timing is now.
  const decision = billedBefore ? ({ mode: "atomic" } as const) : decideFinalBill({ timing, hasDial: input.dial !== undefined });

  let reason: PendingReason;
  let detail: string;
  let heldCode: string | undefined;
  if (decision.mode === "atomic" && !feeMissing) {
    try {
      // A savepoint: a block rolls back the reading, the bill and any hold exception, so the fallback starts clean.
      // The two steps of `disconnect` done here (the office command stays all-or-nothing): ANY refusal of the bill side,
      // not only a `FinalBillBlocked`, must leave the supply status to the fallback below. Physical truth is never held back.
      const done = await tx.transaction(async () => {
        let made: Awaited<ReturnType<typeof billFinal>>;
        try {
          made = await billFinal(env, {
            id: input.id,
            accountId: input.accountId,
            ...(input.servicePointId ? { servicePointId: input.servicePointId } : {}),
            ...(input.dial !== undefined ? { dial: input.dial } : {}),
            ...(input.rollover !== undefined ? { rollover: input.rollover } : {}),
            readAt: input.occurredAt,
            ...(feeItem ? { turnOffFeeChargeItemId: feeItem.item.id } : {}),
            readings: input.readings,
            workOrderId: input.workOrderId,
          });
        } catch (error) {
          if (error instanceof TRPCError && !(error instanceof FinalBillBlocked)) throw new FinalBillBlocked("other", error.message);
          throw error;
        }
        const command = await status();
        return { made, command };
      });
      const { made, command } = done;
      return { outcome: made.bill.outcome === "issued" ? "billed" : "baseline", replayed: command.replayed, pending: null, finalBillDocumentId: made.bill.outcome === "issued" ? made.bill.document.id : null, finalReadingId: made.finalReadingId };
    } catch (error) {
      if (!(error instanceof FinalBillBlocked)) throw error;
      reason = error.reason === "no_dial" ? "no_dial" : error.reason;
      detail = error.message;
      heldCode = error.heldCode;
    }
  } else if (decision.mode === "atomic") {
    reason = "other";
    detail = `The turn-off fee item "${feeCode}" was not found`;
  } else {
    reason = decision.reason;
    detail = reason === "review_mode" ? "Final bills wait for review (billing.finalBill timing)" : "The crew gave no final dial";
  }

  // The physical truth first: the final reading (flagged readings are kept, with Metering's own exception), then the status.
  const tz = (await readSetting(tx, regionalSetting)).value.timeZone;
  const period = periodOfInstant(input.occurredAt, tz);
  const points = await servicePointsOf(tx, input.accountId);
  const point = input.servicePointId ? points.find((p) => p.servicePointId === input.servicePointId) : points[0];
  const meter = (await loadEntitlements(tx)).includes("metering") && point ? await meterInstalledAt(tx, point.servicePointId, input.occurredAt) : null;
  let readingId: string | null = null;
  if (meter && input.dial !== undefined) {
    try {
      const recorded = await tx.transaction(() => recordFinalReading(env, { id: finalReadingId(input.id), meterId: meter.meterId, value: input.dial!, readAt: input.occurredAt, workOrderId: input.workOrderId, ...(input.rollover !== undefined ? { rolloverConfirmed: input.rollover } : {}) }));
      readingId = recorded.reading.id;
      if (!recorded.reading.cleared) {
        reason = "reading_blocked";
        detail = `The final reading was refused: ${recorded.reading.flags.join(", ") || "flagged"}`;
      }
    } catch (error) {
      detail = `${detail}. The final reading could not be stored: ${error instanceof Error ? error.message : "unknown error"}`;
    }
  }
  const command = await status();
  const opened = await openPending(env, {
    disconnectionEventId: input.id,
    accountId: input.accountId,
    servicePointId: point?.servicePointId,
    period,
    dial: input.dial,
    rollover: input.rollover,
    readingId: readingId ?? undefined,
    reason,
    detail,
    data: { turnOffFeeChargeItemCode: feeCode ?? null, turnOffFeeChargeItemId: feeItem?.item.id ?? null, ...(heldCode ? { heldCode } : {}), ...(input.workOrderId ? { workOrderId: input.workOrderId } : {}) },
    occurredAt: input.occurredAt,
  });
  return { outcome: "pending", replayed: command.replayed && opened.replayed, pending: opened.item, finalBillDocumentId: null, finalReadingId: readingId };
}

/** A completed field reconnection. Same as the office command, but never refused because of Billing (the supply is already back). */
export function recordFieldReconnection(env: UserActionEnv, viewer: Viewer | null, input: ReconnectCommand) {
  return reconnect(env, viewer, input, { lenient: true });
}

/* ---------- the queue's own commands ---------- */

const refuse = (message: string, code: "PRECONDITION_FAILED" | "NOT_FOUND" | "BAD_REQUEST" | "CONFLICT" = "PRECONDITION_FAILED") => new TRPCError({ code, message });

export const issuePendingInput = z.object({
  /** The pending item. Issuing is idempotent per item: the bill key is `final:<disconnection event id>`. */
  id: z.uuid(),
  /** A dial entered by the office; the stored one when omitted. */
  dial: z.number().int().min(0).optional(),
  rollover: z.boolean().optional(),
  turnOffFeeChargeItemId: z.uuid().optional(),
  invoiceTypeId: z.uuid().optional(),
  readings: z.array(readingFactSchema).max(60).default([]),
});

async function load(env: UserActionEnv, id: string): Promise<PendingView> {
  const item = await pendingById(env.tx, id);
  if (!item) throw refuse("Final bill item not found", "NOT_FOUND");
  return item;
}

/** Issues the final bill of a pending item through the same path as the atomic disconnection. */
export async function issuePending(env: UserActionEnv, input: z.infer<typeof issuePendingInput>) {
  const first = await load(env, input.id);
  await lockAccount(env.tx, first.accountId);
  const item = await load(env, input.id);
  if (item.status === "issued") return { replayed: true, item, documentId: item.documentId };
  if (item.status !== "pending") throw refuse(`This final bill was ${item.status}`);

  const dial = input.dial ?? item.dial ?? undefined;
  if (dial === undefined) throw refuse("Give the final dial reading", "BAD_REQUEST");
  const rollover = input.rollover ?? item.rollover;
  // The stored reading is reused when the dial is the one the crew read and it was not refused; otherwise the corrected dial gets its own reading.
  const reuse = dial === item.dial && item.reason !== "reading_blocked";
  // The meter read at the disconnection: the stored reading's, else the one installed then. It may have been taken off since (B-12).
  const stored = item.readingId && (await loadEntitlements(env.tx)).includes("metering") ? await readingById(env.tx, item.readingId) : null;
  const feeId = input.turnOffFeeChargeItemId ?? item.data.turnOffFeeChargeItemId ?? undefined;
  const done = await billFinal(env, {
    id: item.disconnectionEventId,
    accountId: item.accountId,
    ...(item.servicePointId ? { servicePointId: item.servicePointId } : {}),
    dial,
    rollover,
    readAt: item.occurredAt ?? new Date(),
    ...(stored ? { meterId: stored.meterId } : {}),
    ...(feeId ? { turnOffFeeChargeItemId: feeId } : {}),
    ...(input.invoiceTypeId ? { invoiceTypeId: input.invoiceTypeId } : {}),
    readings: input.readings,
    corrected: !reuse,
    workOrderId: item.data.workOrderId,
  });
  if (done.bill.outcome === "issued") {
    const closed = await closePending(env, item, "issued", { detail: `Final bill ${done.bill.document.number} issued`, documentId: done.bill.document.id });
    return { replayed: done.bill.replayed, item: closed, documentId: done.bill.document.id };
  }
  const closed = await closePending(env, item, "skipped", { detail: "Closed with no bill: the account has no earlier or initial reading on the meter read at the disconnection, so the final dial only set the baseline" });
  return { replayed: false, item: closed, documentId: null };
}

export const skipPendingInput = z.object({ id: z.uuid(), reason: z.string().trim().min(1, "Say why").max(2000) });

/** Closes a pending item without a bill (the reason is kept). Skipping a skipped item is a replay. */
export async function skipPending(env: UserActionEnv, input: z.infer<typeof skipPendingInput>) {
  const first = await load(env, input.id);
  await lockAccount(env.tx, first.accountId);
  const item = await load(env, input.id);
  if (item.status === "skipped") return { replayed: true, item };
  if (item.status !== "pending") throw refuse(`This final bill was ${item.status}`);
  return { replayed: false, item: await closePending(env, item, "skipped", { detail: input.reason }) };
}
