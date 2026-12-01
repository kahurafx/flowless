import { reconnect as engineReconnect, newAccount } from "@flowless/billing-engine";
import { document, documentLine } from "@flowless/db/schema/billing";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { UserActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { regionalSetting } from "../../kernel/regional";
import { chargesApplyingTo, runStatusCommand, servicePointsOf, type Viewer } from "../accounts";
import { finalReadingId as finalReadingIdOf, meterInstalledAt, readingsFor, recordFinalReading } from "../metering";
import { invoiceTypeIdByCode } from "../tariffs";
import { openCase, type CaseView } from "./cases";
import { derivedId } from "./derived-id";
import { closePending, openForAccount, supersededBy, turnOffFeeKey, type PendingView } from "./final-queue";
import { postOneOffCharge, type OneOffChargeResult } from "./one-off";
import { raiseException } from "../../kernel/exception-store";
import { finalInputSchema, issueFinal } from "./final";
import { lockAccount } from "./post";
import { finalHistory, periodOfInstant, type RunReading } from "./run-input";
import { billingPolicySetting } from "./settings";
import { readingFactSchema, todayOf } from "./usage";

/*
 * Disconnection and reconnection (B-12, B-19). One command each:
 *
 * `disconnect` (keyed by a client-minted disconnection id): the mandatory final reading goes to
 * Metering for a metered account, the final bill (the month in full plus the turn-off fee)
 * posts once, then Accounts' `disconnect_service` command runs as the actor. Every step is
 * idempotent on the same id (reading id and bill key derive from it, the Accounts command takes
 * it), so a retry repeats nothing; any refusal rolls the whole transaction back, so there is
 * never a half-done disconnection. Charges after it follow Accounts' status table (C-04).
 *
 * `reconnect`: billing restarts from the final reading. No reading is stored (so an account
 * cannot hold two different readings in a month). The engine compares the dial found with the
 * final one; a moved dial (up, or down) still reconnects but opens an illegal-consumption case
 * and its exception. The units that moved are not billed here: the next reading's span covers
 * them.
 */

export { derivedId };

/** Why the final bill could not be made with the disconnection (B-12). The supply status is never held back by it. */
export type BlockedReason = "no_dial" | "reading_blocked" | "held_bill" | "other";

export class FinalBillBlocked extends TRPCError {
  constructor(readonly reason: BlockedReason, message: string, code: "PRECONDITION_FAILED" | "BAD_REQUEST" = "PRECONDITION_FAILED", readonly heldCode?: string) {
    super({ code, message });
  }
}

const refuse = (message: string, code: "PRECONDITION_FAILED" | "BAD_REQUEST" | "NOT_FOUND" = "PRECONDITION_FAILED") => new TRPCError({ code, message });

export const disconnectInput = z.object({
  /** The disconnection event's id, minted by the client: one final bill, one reading, one status command. */
  id: z.uuid(),
  accountId: z.uuid(),
  servicePointId: z.uuid().optional(),
  /** The final dial. Required for a metered account (B-12) and when Metering is not licensed. */
  dial: z.number().int().min(0).optional(),
  rollover: z.boolean().optional(),
  /** When the final reading was taken (default now). */
  readAt: z.date().optional(),
  reason: z.string().trim().min(1, "Say why").max(500),
  reasonCode: z.string().trim().min(1).max(40).optional(),
  note: z.string().trim().max(2000).optional(),
  turnOffFeeChargeItemId: z.uuid().optional(),
  /** Defaults to the usage invoice type of `billing.policy`. */
  invoiceTypeId: z.uuid().optional(),
  /** Reading history, only when Metering is not licensed or the account has no meter. */
  readings: z.array(readingFactSchema).max(60).default([]),
});

/** What the final bill needs from the event. */
export interface FinalCore {
  id: string;
  accountId: string;
  servicePointId?: string | undefined;
  dial?: number | undefined;
  rollover?: boolean | undefined;
  readAt?: Date | undefined;
  turnOffFeeChargeItemId?: string | undefined;
  invoiceTypeId?: string | undefined;
  readings: z.infer<typeof readingFactSchema>[];
  /** The meter read at the disconnection, when known (a pending item's stored reading); else the one installed at `readAt`. */
  meterId?: string | undefined;
  /** The dial was corrected after the event: the reading gets an id of its own (a stored or refused one keeps the event's). */
  corrected?: boolean | undefined;
  /** The field job the dial was read on: its photo is the reading's evidence (M-04). */
  workOrderId?: string | undefined;
}

export async function finalContext(env: UserActionEnv, input: Pick<FinalCore, "accountId" | "servicePointId" | "readAt" | "invoiceTypeId" | "meterId">) {
  const { tx } = env;
  const facts = await chargesApplyingTo(tx, input.accountId);
  if (!facts) throw refuse("Account not found", "NOT_FOUND");
  if (!facts.categoryId) throw new FinalBillBlocked("other", "The account has no tariff category");
  const policy = (await readSetting(tx, billingPolicySetting)).value;
  const invoiceTypeId = input.invoiceTypeId ?? (await invoiceTypeIdByCode(tx, env.organizationId, policy.usageInvoiceTypeCode));
  if (!invoiceTypeId) throw new FinalBillBlocked("other", `No invoice type with code "${policy.usageInvoiceTypeCode}" (billing.policy usageInvoiceTypeCode)`);
  const tz = (await readSetting(tx, regionalSetting)).value.timeZone;
  const metering = (await loadEntitlements(tx)).includes("metering");
  const points = await servicePointsOf(tx, input.accountId);
  const point = input.servicePointId ? points.find((p) => p.servicePointId === input.servicePointId) : points[0];
  if (input.servicePointId && !point) throw refuse("That service point does not belong to the account", "NOT_FOUND");
  const readAt = input.readAt ?? new Date();
  // The meter that was installed when the customer was read (B-12), also when it has been taken off since: a final bill is
  // priced from what was recorded at the disconnection, never from live state. The caller may name it (a stored reading's meter).
  const meter = metering && point ? (input.meterId ? { meterId: input.meterId } : await meterInstalledAt(tx, point.servicePointId, readAt)) : null;
  return { facts, policy, invoiceTypeId, tz, point, meter, readAt, period: periodOfInstant(readAt, tz) };
}

/**
 * The final reading (metered) and the final bill, without the status command. Throws `FinalBillBlocked` when the
 * bill cannot be made; the caller decides whether that stops the disconnection (the office command) or only queues
 * the bill (the field flow).
 */
export async function billFinal(env: UserActionEnv, input: FinalCore) {
  const { tx } = env;
  await lockAccount(tx, input.accountId);
  const c = await finalContext(env, input);
  const { facts, invoiceTypeId, tz, point, meter, readAt, period } = c;

  if (input.dial === undefined) {
    throw new FinalBillBlocked("no_dial", meter ? "A metered account needs its final reading to be disconnected (B-12)" : "Give the final dial reading", "BAD_REQUEST");
  }

  let readings = input.readings;
  let finalReadingId: string | null = null;
  if (meter && point) {
    const recorded = await recordFinalReading(env, { id: finalReadingIdOf(input.id, input.corrected ? { dial: input.dial, rollover: input.rollover ?? false } : undefined), meterId: meter.meterId, value: input.dial, readAt, workOrderId: input.workOrderId, ...(input.rollover !== undefined ? { rolloverConfirmed: input.rollover } : {}) });
    if (!recorded.reading.cleared) {
      throw new FinalBillBlocked("reading_blocked", `The final reading was refused: ${recorded.reading.flags.join(", ") || "flagged"}. Check the dial, or confirm a rollover, and send it again.`);
    }
    finalReadingId = recorded.reading.id;
    const views = await readingsFor(tx, { servicePointId: point.servicePointId, to: readAt, validOnly: true, actualOnly: true, limit: 200 });
    const run: RunReading[] = views.map((v) => ({ id: v.id, meterId: v.meterId, value: v.value, readAt: v.readAt, recordedAt: v.recordedAt, purpose: v.purpose, kind: v.kind, status: v.status, cleared: v.cleared, rolloverConfirmed: v.rolloverConfirmed, replacesReadingId: v.replacesReadingId, dialDigits: v.dialDigits }));
    readings = finalHistory(run, meter.meterId, period, tz).slice(-60).map((h) => ({ period: h.period, kind: "actual" as const, dial: h.dial, ...(h.units !== undefined ? { units: h.units } : {}), ...(h.months !== undefined ? { months: h.months } : {}), flags: h.flags }));
  }

  const bill = await issueFinal(
    env,
    finalInputSchema.parse({
      eventKey: input.id,
      accountId: input.accountId,
      customerId: facts.customerId,
      categoryId: facts.categoryId,
      invoiceTypeId,
      ...(point ? { servicePointId: point.servicePointId } : {}),
      period,
      dial: input.dial,
      ...(input.rollover !== undefined ? { rollover: input.rollover } : {}),
      readings,
      ...(input.turnOffFeeChargeItemId ? { turnOffFeeChargeItemId: input.turnOffFeeChargeItemId } : {}),
    }),
  );
  if (bill.outcome === "held") throw new FinalBillBlocked("held_bill", `The final bill is held (${bill.code}): ${bill.message}`, "PRECONDITION_FAILED", bill.code);
  if (bill.outcome === "skipped" || bill.outcome === "duplicate" || bill.outcome === "none") throw new FinalBillBlocked("other", "The final bill could not be made for this period");
  // `baseline`: the account has no earlier reading, so the final dial only set the baseline and nothing is billed.
  return { bill, finalReadingId, period };
}

export async function disconnect(env: UserActionEnv, viewer: Viewer | null, input: z.infer<typeof disconnectInput>) {
  const done = await billFinal(env, input);
  const { bill, finalReadingId } = done;
  const result = await runStatusCommand(env, viewer, {
    id: input.id,
    accountId: input.accountId,
    kind: "disconnect_service",
    reason: input.reason,
    reasonCode: input.reasonCode,
    note: input.note,
  });
  return {
    replayed: result.replayed,
    finalReadingId,
    finalBill: bill.outcome === "issued" ? bill.document : null,
    finalBillOutcome: bill.outcome,
    account: result.account,
  };
}

export const reconnectInput = z.object({
  /** The reconnection event's id, minted by the client. */
  id: z.uuid(),
  accountId: z.uuid(),
  /** The dial found at reconnection. */
  dial: z.number().int().min(0),
  reason: z.string().trim().min(1, "Say why").max(500),
  reasonCode: z.string().trim().min(1).max(40).optional(),
  note: z.string().trim().max(2000).optional(),
});

export type ReconnectOptions = {
  /** The field flow: never refuse because of Billing. An unrelated pending item stays pending, and no final bill on file reconnects through Accounts alone. */
  lenient?: boolean;
};

/** The turn-off fee of a superseded final bill, posted once as a one-off charge. A failure is a visible exception, never a refused reconnection. */
async function postSupersededFee(env: UserActionEnv, item: PendingView): Promise<{ outcome: "posted" | "not_applicable" | "none" | "failed"; documentId?: string; message?: string }> {
  const code = item.data.turnOffFeeChargeItemCode;
  if (!code) return { outcome: "none" };
  const fail = async (message: string) => {
    await raiseException(env.tx, env.organizationId, {
      type: "FINAL_BILL_PENDING",
      source: "billing",
      title: `Turn-off fee not charged for ${item.period}`,
      detail: message,
      subject: { kind: "account", ref: item.accountId },
      ownerUserId: env.actor.userId,
      dedupeKey: `turnoff_fee:${item.disconnectionEventId}`,
    });
    return { outcome: "failed" as const, message };
  };
  try {
    const policy = (await readSetting(env.tx, billingPolicySetting)).value;
    const result: OneOffChargeResult = await env.tx.transaction(() =>
      postOneOffCharge(env, {
        idempotencyKey: turnOffFeeKey(item.disconnectionEventId),
        accountId: item.accountId,
        chargeItemCode: code,
        invoiceTypeCode: policy.usageInvoiceTypeCode,
        quantity: "1",
        pricing: { kind: "charge_item_price" },
        description: "Turn-off fee",
        servicePointId: item.servicePointId ?? undefined,
        source: { turnOff: true, disconnectionEventId: item.disconnectionEventId },
      }),
    );
    if (result.outcome === "posted") return { outcome: "posted", documentId: result.documentId };
    await fail(result.message);
    return { outcome: "not_applicable", message: result.message };
  } catch (error) {
    return fail(error instanceof Error ? error.message : "The turn-off fee could not be posted");
  }
}

/** The field flow may have no dial found; the office command always has one. */
export type ReconnectCommand = Omit<z.infer<typeof reconnectInput>, "dial"> & { dial?: number | undefined };

export async function reconnect(env: UserActionEnv, viewer: Viewer | null, input: ReconnectCommand, options: ReconnectOptions = {}) {
  const { tx } = env;
  await lockAccount(tx, input.accountId);
  const facts = await chargesApplyingTo(tx, input.accountId);
  if (!facts) throw refuse("Account not found", "NOT_FOUND");
  const currentPeriod = (await todayOf(tx)).slice(0, 7);

  // A retry of a reconnection that superseded a pending final bill: Accounts replays it, nothing else repeats.
  const already = await supersededBy(tx, input.id);
  if (already) {
    const again = await runStatusCommand(env, viewer, { id: input.id, accountId: input.accountId, kind: "reconnect_service", reason: input.reason, reasonCode: input.reasonCode, note: input.note });
    return { replayed: true, outcome: "reconnected" as const, movedBy: 0, finalDial: already.dial, case: null, account: again.account, supersededFinalBill: already.id, turnOffFee: null };
  }

  // B-12: a final bill still pending in this period is superseded; the regular cycle bills the month in full.
  const open = await openForAccount(tx, input.accountId);
  const superseded = open.find((i) => i.period === currentPeriod);
  if (!superseded && open.length > 0 && !options.lenient) {
    throw refuse(`The final bill for ${open[0]!.period} is still pending: issue or skip it (billing.finalBills) before reconnecting`);
  }

  // The dial to restart from: the pending item's, else the newest live final bill's recorded one.
  let finalDial: number | undefined;
  let finalPeriod: string | undefined;
  if (superseded) {
    if (superseded.dial !== null) {
      finalDial = superseded.dial;
      finalPeriod = superseded.period;
    }
  } else {
    const [finalDoc] = await tx
      .select({ id: document.id, periodTo: document.periodTo })
      .from(document)
      .where(and(eq(document.accountId, input.accountId), eq(document.finalBill, true), sql`not exists (select 1 from billing.document r where r.reverses_document_id = ${document.id})`))
      .orderBy(desc(document.createdAt))
      .limit(1);
    if (finalDoc?.periodTo) {
      const lines = await tx.select({ calculation: documentLine.calculation }).from(documentLine).where(eq(documentLine.documentId, finalDoc.id));
      finalDial = lines.map((l) => (l.calculation as { finalDial?: number } | null)?.finalDial).find((d) => typeof d === "number");
      finalPeriod = finalDoc.periodTo.slice(0, 7);
    }
    if (finalDial === undefined && !options.lenient) {
      throw refuse(finalDoc?.periodTo ? "The final bill does not record its final reading; reconnect it through accounts.reconnectService" : "There is no final bill with a final reading on file for this account; reconnect it through accounts.reconnectService");
    }
  }

  let outcomeKind: "reconnected" | "suspected_illegal_consumption" = "reconnected";
  let movedBy = 0;
  let revenueCase: CaseView | null = null;
  if (finalDial !== undefined && finalPeriod !== undefined && input.dial !== undefined) {
    const engine = {
      ...newAccount({ status: "DISCONNECTED" }),
      readings: [{ id: 1, period: finalPeriod, kind: "actual" as const, dial: finalDial, voided: false, flags: [] }],
      docs: [{ id: 2, period: finalPeriod, type: "invoice" as const, lines: [], total: 0n, readingId: 1, final: true, voided: false }],
      seq: 2,
    };
    const { outcome } = engineReconnect(engine, currentPeriod, { dial: input.dial, key: input.id });
    // The field flow never refuses (the supply is already back); the office command does.
    if (outcome.kind === "held" && !options.lenient) throw refuse(`${outcome.exception.code}: ${outcome.exception.message}`);
    if (outcome.kind === "suspected_illegal_consumption") {
      outcomeKind = "suspected_illegal_consumption";
      movedBy = outcome.movedBy;
      const points = await servicePointsOf(tx, input.accountId);
      const opened = await openCase(env, {
        id: derivedId(`reconnect-case:${input.id}`),
        kind: "illegal_consumption",
        accountId: input.accountId,
        ...(points[0] ? { servicePointId: points[0].servicePointId } : {}),
        title: `Suspected illegal consumption at reconnection of ${facts.number}`,
        detail: outcome.exception.message + (outcome.movedBy < 0 ? " The dial is lower than at disconnection (tampering or a misread)." : ""),
        data: { finalDial, foundDial: input.dial, movedBy: outcome.movedBy, finalPeriod, reconnectionId: input.id },
      });
      revenueCase = opened.case;
    }
  }

  const result = await runStatusCommand(env, viewer, {
    id: input.id,
    accountId: input.accountId,
    kind: "reconnect_service",
    reason: input.reason,
    reasonCode: input.reasonCode,
    note: input.note,
  });

  // The account is active again, so the C-04 table takes the turn-off fee as a one-off charge (once, keyed by the disconnection event).
  let supersededItem: string | null = null;
  let turnOffFee: Awaited<ReturnType<typeof postSupersededFee>> | null = null;
  if (superseded) {
    turnOffFee = await postSupersededFee(env, superseded);
    await closePending(env, superseded, "superseded", { detail: `Reconnected in ${currentPeriod}; the regular cycle bills the month in full`, data: { reconnectionId: input.id, turnOffFee: turnOffFee.outcome } });
    supersededItem = superseded.id;
  }
  return {
    replayed: result.replayed,
    outcome: outcomeKind === "reconnected" ? ("reconnected" as const) : ("reconnected_suspected_illegal_consumption" as const),
    movedBy,
    finalDial: finalDial ?? null,
    case: revenueCase,
    account: result.account,
    supersededFinalBill: supersededItem,
    turnOffFee,
  };
}
