import type { Transaction } from "@flowless/db";
import { disputeCase, disputeEvent } from "@flowless/db/schema/collections";
import { DISPUTE_OUTCOMES, OPEN_DISPUTE_STATUSES, type DisputeEventKind, type DisputeOutcome, type DisputeStatus } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { randomInt } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { systemEnv, type ActionEnv, type UserActionEnv } from "../../kernel/action-env";
import { defineApprovalConsumer, requestApproval } from "../../kernel/approval-store";
import { readSetting } from "../../kernel/config-store";
import { defineConsumer } from "../../kernel/events";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { isUniqueViolation } from "../../kernel/pg-errors";
import { tidy } from "../../kernel/text";
import type { WorkRegistry } from "../../kernel/work";
import { accountRefsById, servicePointsOf } from "../accounts";
import { billFacts, postApprovedCredit } from "../billing";
import { accountsWithOpenDisagreement } from "../metering";
import { complaintSummary, linkComplaintCase } from "../portal";
import { disputeInspectionCapture, raiseWorkOrder, workOrderCompleted, workOrderStatusChanged } from "../work-orders";
import { computeRebate, disputeRebateApproval, disputesSetting, rebateRequestSchema, DISPUTE_REBATE_KIND } from "./dispute-policy";
import { disputeClosed, disputeDecided, disputeOpened } from "./events";
import type { OpenDispute } from "./ports";
import { derivedId } from "./service-requests";

/*
 * Dispute cases (D-04). A case is about a bill (or a period) of an account. It is opened by staff, from a portal
 * complaint (Portal's `linkComplaintCase` records the link when Portal is licensed) or from a reading disagreement
 * (Metering's open case, checked while Metering is licensed). Everything that happens is an insert-only
 * `dispute_event`; the case row follows the log and the database refuses any status change the newest event does
 * not describe:
 *   open -> pending_approval (a rebate was proposed) -> approved (final K-05 level) -> closed (credit note posted)
 *   open -> closed (rejected, or settled with no money)   open -> cancelled   pending_approval -> open (rejected)
 * An inspection is a Work Orders job of kind `dispute_inspection` (photos, GPS, finding); its completion records the
 * finding on the case. Without Work Orders the office records the finding itself. The rebate is posted to Billing as
 * a credit note through its published `postApprovedCredit`, only after the last approval level, idempotent by the
 * approval; a failed post leaves the case `approved` and raises DISPUTE_REBATE_FAILED for the opener to retry.
 */

export type DisputeRow = typeof disputeCase.$inferSelect;
export type DisputeEventRow = typeof disputeEvent.$inferSelect;

export const isOpenDispute = (status: DisputeStatus) => (OPEN_DISPUTE_STATUSES as readonly string[]).includes(status);

const refuse = (message: string, code: TRPCError["code"] = "PRECONDITION_FAILED") => new TRPCError({ code, message });
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newReference = () => `DP-${Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`;
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

export async function getDispute(tx: Transaction, id: string, lock = false): Promise<DisputeRow> {
  const query = tx.select().from(disputeCase).where(eq(disputeCase.id, id));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Dispute not found" });
  return row;
}

export async function disputeEvents(tx: Transaction, id: string): Promise<DisputeEventRow[]> {
  return tx.select().from(disputeEvent).where(eq(disputeEvent.disputeId, id)).orderBy(asc(disputeEvent.seq));
}

/** An inspection job was asked for and no finding has come in (from the job or from the office) since. */
export function inspectionPending(row: Pick<DisputeRow, "workOrderId">, events: readonly Pick<DisputeEventRow, "kind" | "seq">[]): boolean {
  if (!row.workOrderId) return false;
  const requested = Math.max(0, ...events.filter((e) => e.kind === "inspection_requested").map((e) => e.seq));
  const found = Math.max(0, ...events.filter((e) => e.kind === "finding_recorded").map((e) => e.seq));
  return requested > found;
}

export const presentDispute = (row: DisputeRow, account?: { number: string; customerName: string } | null) => ({
  id: row.id,
  reference: row.reference,
  accountId: row.accountId,
  accountNumber: account?.number ?? null,
  customerName: account?.customerName ?? null,
  billDocumentId: row.billDocumentId,
  billNumber: row.billNumber,
  period: row.period,
  summary: row.summary,
  origin: row.origin,
  complaintId: row.complaintId,
  disagreementId: row.disagreementId,
  status: row.status,
  outcome: row.outcome,
  rebateAmount: row.rebateAmount,
  approvalId: row.approvalId,
  creditDocumentId: row.creditDocumentId,
  creditNumber: row.creditNumber,
  workOrderId: row.workOrderId,
  workOrderCode: row.workOrderCode,
  openedByUserId: row.openedByUserId,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  closedAt: row.closedAt,
});

export const presentDisputeEvent = (e: DisputeEventRow) => ({ id: e.id, seq: e.seq, kind: e.kind, fromStatus: e.fromStatus, toStatus: e.toStatus, note: e.note, data: e.data, actorUserId: e.actorUserId, source: e.source, createdAt: e.createdAt });

export const disputeFilter = z.object({
  status: z.enum(["open", "pending_approval", "approved", "closed", "cancelled"]).optional(),
  open: z.boolean().optional(),
  accountId: z.uuid().optional(),
  limit: z.number().int().min(1).max(500).default(100),
  offset: z.number().int().min(0).default(0),
});

export async function listDisputes(tx: Transaction, f: z.infer<typeof disputeFilter>) {
  return tx
    .select()
    .from(disputeCase)
    .where(and(f.status ? eq(disputeCase.status, f.status) : undefined, f.open ? isNull(disputeCase.closedAt) : undefined, f.accountId ? eq(disputeCase.accountId, f.accountId) : undefined))
    .orderBy(desc(disputeCase.createdAt), asc(disputeCase.id))
    .limit(f.limit)
    .offset(f.offset);
}

/** The Collections exclusions port (D-02): accounts with a dispute still open. Registered by `registerKernel`. */
export async function openDisputesOf(tx: Transaction, accountIds: readonly string[]): Promise<Map<string, OpenDispute[]>> {
  const out = new Map<string, OpenDispute[]>();
  if (accountIds.length === 0) return out;
  const rows = await tx.select().from(disputeCase).where(and(inArray(disputeCase.accountId, [...accountIds]), isNull(disputeCase.closedAt))).orderBy(asc(disputeCase.createdAt));
  for (const r of rows) out.set(r.accountId, [...(out.get(r.accountId) ?? []), { disputeId: r.id, reference: r.reference }]);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// One logged step

interface Step {
  id?: string | undefined;
  kind: DisputeEventKind;
  to: DisputeStatus;
  note?: string | null | undefined;
  data?: Record<string, unknown>;
  set?: Partial<Pick<typeof disputeCase.$inferInsert, "outcome" | "rebateAmount" | "approvalId" | "creditDocumentId" | "creditNumber" | "workOrderId" | "workOrderCode" | "complaintId" | "disagreementId">>;
}

/** Writes the event, then moves the row to match; the database refuses a row change the newest event does not describe. */
async function step(env: ActionEnv, row: DisputeRow, s: Step): Promise<DisputeRow> {
  const note = s.note == null ? null : tidy(s.note) || null;
  await env.tx.insert(disputeEvent).values({
    ...(s.id ? { id: s.id } : {}),
    organizationId: env.organizationId,
    disputeId: row.id,
    kind: s.kind,
    fromStatus: row.status,
    toStatus: s.to,
    note,
    data: s.data ?? {},
    actorUserId: env.actor.userId,
    source: env.source,
  });
  const closing = s.to === "closed" || s.to === "cancelled";
  const [next] = await env.tx
    .update(disputeCase)
    .set({ status: s.to, updatedAt: new Date(), ...(closing ? { closedAt: new Date() } : {}), ...(s.set ?? {}) })
    .where(eq(disputeCase.id, row.id))
    .returning();
  await env.audit({
    action: `collections.dispute_${s.kind}`,
    subjectType: "collections_dispute",
    subjectId: row.id,
    before: { status: row.status },
    after: { status: next!.status, note, ...(s.data ?? {}) },
  });
  return next!;
}

async function replayOf(tx: Transaction, id: string | undefined, disputeId: string, kind: DisputeEventKind): Promise<boolean> {
  if (!id) return false;
  const [seen] = await tx.select().from(disputeEvent).where(eq(disputeEvent.id, id));
  if (!seen) return false;
  if (seen.disputeId !== disputeId || seen.kind !== kind) throw refuse("That id was used for another step", "CONFLICT");
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Opening and linking

export const openInput = z.object({
  /** Minted by the client: the same id again returns the case. */
  id: z.uuid().optional(),
  accountId: z.uuid(),
  billDocumentId: z.uuid().optional(),
  period: z.string().regex(PERIOD, "Use YYYY-MM").optional(),
  summary: z.string().trim().min(1).max(2000),
  /** A Portal complaint this case carries on (an opaque id; Portal is told when it is licensed). */
  complaintId: z.uuid().optional(),
  /** A Metering reading disagreement (opaque; checked while Metering is licensed). */
  disagreementId: z.uuid().optional(),
});
export type OpenInput = z.infer<typeof openInput>;

async function checkComplaint(env: ActionEnv, licensed: readonly string[], accountId: string, complaintId: string) {
  if (!licensed.includes("portal")) return;
  const summary = await complaintSummary(env.tx, complaintId);
  if (!summary) throw refuse("That complaint does not exist", "NOT_FOUND");
  if (summary.accountId && summary.accountId !== accountId) throw refuse("That complaint is about another account", "BAD_REQUEST");
}

async function checkDisagreement(env: ActionEnv, licensed: readonly string[], accountId: string, disagreementId: string) {
  if (!licensed.includes("metering")) return;
  const open = (await accountsWithOpenDisagreement(env.tx, [accountId])).get(accountId) ?? [];
  if (!open.some((d) => d.disagreementId === disagreementId)) throw refuse("That is not an open reading disagreement of this account", "BAD_REQUEST");
}

async function tellPortal(env: ActionEnv, licensed: readonly string[], complaintId: string | null | undefined, reference: string) {
  if (complaintId && licensed.includes("portal")) await linkComplaintCase(env, { complaintId, kind: "dispute", ref: reference });
}

export async function openDispute(env: UserActionEnv, rawInput: OpenInput) {
  const input = openInput.parse(rawInput);
  const { tx } = env;
  if (input.id) {
    const [seen] = await tx.select().from(disputeCase).where(eq(disputeCase.id, input.id));
    if (seen) {
      if (seen.accountId !== input.accountId) throw refuse("That id was used for another dispute", "CONFLICT");
      return { dispute: seen, replayed: true };
    }
  }
  const account = (await accountRefsById(tx, [input.accountId])).get(input.accountId);
  if (!account) throw refuse("Account not found", "NOT_FOUND");
  const licensed = await loadEntitlements(tx);
  let billNumber: string | null = null;
  if (input.billDocumentId) {
    const bill = await billFacts(tx, input.billDocumentId);
    if (!bill || bill.accountId !== input.accountId) throw refuse("That bill is not on this account", "BAD_REQUEST");
    if (bill.kind !== "invoice" && bill.kind !== "debit_note") throw refuse("Only an invoice or a debit note can be disputed", "BAD_REQUEST");
    if (bill.voided) throw refuse("That bill has been voided", "BAD_REQUEST");
    billNumber = bill.number;
  }
  if (input.complaintId) await checkComplaint(env, licensed, input.accountId, input.complaintId);
  if (input.disagreementId) await checkDisagreement(env, licensed, input.accountId, input.disagreementId);

  const subjectKey = input.billDocumentId ? `bill:${input.billDocumentId}` : input.period ? `period:${input.period}` : "account";
  const [open] = await tx.select({ reference: disputeCase.reference }).from(disputeCase).where(and(eq(disputeCase.accountId, input.accountId), eq(disputeCase.subjectKey, subjectKey), isNull(disputeCase.closedAt)));
  if (open) throw refuse(`There is already an open dispute (${open.reference}) for this account and ${subjectKey === "account" ? "subject" : subjectKey.split(":")[0]}`, "CONFLICT");

  const origin = input.complaintId ? "complaint" : input.disagreementId ? "reading_disagreement" : "staff";
  let row: DisputeRow;
  try {
    [row] = (await tx.transaction((sp) =>
      sp
        .insert(disputeCase)
        .values({
          ...(input.id ? { id: input.id } : {}),
          organizationId: env.organizationId,
          reference: newReference(),
          accountId: input.accountId,
          subjectKey,
          billDocumentId: input.billDocumentId ?? null,
          billNumber,
          period: input.period ?? null,
          summary: tidy(input.summary),
          origin,
          complaintId: input.complaintId ?? null,
          disagreementId: input.disagreementId ?? null,
          openedByUserId: env.actor.userId,
        })
        .returning(),
    )) as [DisputeRow];
  } catch (error) {
    if (isUniqueViolation(error)) throw refuse("There is already an open dispute for this account and subject", "CONFLICT");
    throw error;
  }
  await tx.insert(disputeEvent).values({
    organizationId: env.organizationId,
    disputeId: row.id,
    kind: "opened",
    toStatus: "open",
    data: { origin, billNumber, period: input.period ?? null },
    actorUserId: env.actor.userId,
    source: env.source,
  });
  await env.audit({ action: "collections.dispute_opened", subjectType: "collections_dispute", subjectId: row.id, after: { reference: row.reference, accountId: row.accountId, subjectKey, origin } });
  await env.publish(disputeOpened, { disputeId: row.id, reference: row.reference, accountId: row.accountId, billDocumentId: row.billDocumentId, period: row.period, origin });
  await tellPortal(env, licensed, input.complaintId, row.reference);
  return { dispute: row, replayed: false };
}

/** Ties a complaint and/or a reading disagreement to an open case (a later discovery); both are opaque references. */
export async function linkDispute(env: UserActionEnv, id: string, input: { complaintId?: string | undefined; disagreementId?: string | undefined; eventId?: string | undefined }) {
  if (!input.complaintId && !input.disagreementId) throw refuse("Name a complaint or a reading disagreement", "BAD_REQUEST");
  if (await replayOf(env.tx, input.eventId, id, "linked")) return { dispute: await getDispute(env.tx, id), replayed: true };
  const row = await getDispute(env.tx, id, true);
  if (!isOpenDispute(row.status)) throw refuse(`The dispute is ${row.status}`);
  const licensed = await loadEntitlements(env.tx);
  const set: NonNullable<Step["set"]> = {};
  if (input.complaintId && input.complaintId !== row.complaintId) {
    if (row.complaintId) throw refuse("The dispute already carries another complaint", "CONFLICT");
    await checkComplaint(env, licensed, row.accountId, input.complaintId);
    set.complaintId = input.complaintId;
  }
  if (input.disagreementId && input.disagreementId !== row.disagreementId) {
    if (row.disagreementId) throw refuse("The dispute already carries another reading disagreement", "CONFLICT");
    await checkDisagreement(env, licensed, row.accountId, input.disagreementId);
    set.disagreementId = input.disagreementId;
  }
  if (Object.keys(set).length === 0) return { dispute: row, replayed: true };
  const next = await step(env, row, { id: input.eventId, kind: "linked", to: row.status, data: { complaintId: set.complaintId ?? null, disagreementId: set.disagreementId ?? null }, set });
  await tellPortal(env, licensed, set.complaintId, row.reference);
  return { dispute: next, replayed: false };
}

export async function noteDispute(env: UserActionEnv, id: string, input: { note: string; eventId?: string | undefined }) {
  if (await replayOf(env.tx, input.eventId, id, "noted")) return { dispute: await getDispute(env.tx, id), replayed: true };
  const row = await getDispute(env.tx, id, true);
  if (!isOpenDispute(row.status)) throw refuse(`The dispute is ${row.status}`);
  return { dispute: await step(env, row, { id: input.eventId, kind: "noted", to: row.status, note: input.note }), replayed: false };
}

export async function cancelDispute(env: UserActionEnv, id: string, input: { note: string; eventId?: string | undefined }) {
  if (await replayOf(env.tx, input.eventId, id, "cancelled")) return { dispute: await getDispute(env.tx, id), replayed: true };
  const row = await getDispute(env.tx, id, true);
  if (row.status !== "open") throw refuse(row.status === "pending_approval" || row.status === "approved" ? "A rebate is with the approvers; wait for the decision" : `The dispute is already ${row.status}`);
  const next = await step(env, row, { id: input.eventId, kind: "cancelled", to: "cancelled", note: input.note });
  await env.publish(disputeClosed, { disputeId: row.id, reference: row.reference, accountId: row.accountId, status: "cancelled", outcome: null, rebateAmount: null, creditDocumentId: null });
  return { dispute: next, replayed: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Inspection and finding

export async function requestInspection(env: UserActionEnv, work: WorkRegistry, id: string, input: { assigneeId?: string | null | undefined; dueAt?: Date | undefined }) {
  const { tx } = env;
  const row = await getDispute(tx, id, true);
  if (row.status !== "open") throw refuse(`The dispute is ${row.status}`);
  const events = await disputeEvents(tx, id);
  if (inspectionPending(row, events)) return { workOrderId: row.workOrderId!, workOrderCode: row.workOrderCode!, replayed: true };
  if (!(await loadEntitlements(tx)).includes("work-orders")) throw refuse("Work Orders is not licensed; record the finding by hand");
  const [point] = await servicePointsOf(tx, row.accountId);
  if (!point) throw refuse("The account has no service point to inspect");
  const attempt = events.filter((e) => e.kind === "inspection_requested").length;
  const job = await raiseWorkOrder(env, work, {
    id: derivedId(`dispute-inspection:${row.id}:${attempt}`),
    kind: "dispute_inspection",
    title: `Inspect for dispute ${row.reference}`,
    description: row.summary,
    assetId: point.servicePointId,
    source: "Collections",
    assigneeId: input.assigneeId ?? null,
    areaId: point.areaId,
    routeId: point.routeId,
    ...(input.dueAt ? { dueAt: input.dueAt } : {}),
  });
  await step(env, row, { kind: "inspection_requested", to: "open", data: { workOrderId: job.id, workOrderCode: job.code }, set: { workOrderId: job.id, workOrderCode: job.code } });
  return { workOrderId: job.id, workOrderCode: job.code, replayed: job.replayed };
}

export const findingInput = z.object({
  eventId: z.uuid().optional(),
  finding: z.string().trim().min(1, "Record the finding").max(2000),
  meterCondition: z.enum(["working", "faulty", "missing", "not_inspected"]).default("not_inspected"),
  meterReading: z.string().trim().max(40).optional(),
  /** Where the evidence is kept when no Work Orders job holds the photos and position (a file number, a note). */
  evidence: z.string().trim().max(1000).optional(),
});

/** The office records the finding itself (Work Orders unlicensed, or the visit was not a job). */
export async function recordFinding(env: UserActionEnv, id: string, rawInput: z.input<typeof findingInput>) {
  const input = findingInput.parse(rawInput);
  if (await replayOf(env.tx, input.eventId, id, "finding_recorded")) return { dispute: await getDispute(env.tx, id), replayed: true };
  const row = await getDispute(env.tx, id, true);
  if (!isOpenDispute(row.status)) throw refuse(`The dispute is ${row.status}`);
  const next = await step(env, row, {
    id: input.eventId,
    kind: "finding_recorded",
    to: row.status,
    data: { source: "office", finding: input.finding, meterCondition: input.meterCondition, meterReading: input.meterReading ?? null, evidence: input.evidence ?? null },
  });
  return { dispute: next, replayed: false };
}

/** A completed `dispute_inspection` job records its finding on its case. Once per job (the event id is derived from it). */
export const recordInspectionFinding = defineConsumer({
  name: "collections.dispute_inspection_finding",
  module: "collections",
  event: workOrderCompleted,
  async handle(ctx, e) {
    if (e.kind !== "dispute_inspection") return;
    const [row] = await ctx.tx.select().from(disputeCase).where(eq(disputeCase.workOrderId, e.workOrderId));
    if (!row || !isOpenDispute(row.status)) return;
    const eventId = derivedId(`dispute-finding:${e.workOrderId}`);
    const [seen] = await ctx.tx.select({ id: disputeEvent.id }).from(disputeEvent).where(eq(disputeEvent.id, eventId));
    if (seen) return;
    const env = systemEnv(ctx.tx, ctx.organizationId);
    const capture = disputeInspectionCapture.safeParse(e.capture);
    const locked = await getDispute(ctx.tx, row.id, true);
    if (capture.success) {
      await step(env, locked, {
        id: eventId,
        kind: "finding_recorded",
        to: locked.status,
        data: { source: "work_order", workOrderId: e.workOrderId, workOrderCode: e.code, outcome: e.outcome, completedByUserId: e.completedByUserId, ...capture.data },
      });
    } else {
      await step(env, locked, { id: eventId, kind: "finding_recorded", to: locked.status, data: { source: "work_order", workOrderId: e.workOrderId, workOrderCode: e.code, outcome: e.outcome, finding: "The job was completed without a usable finding; record it by hand" } });
    }
  },
});

/** A cancelled inspection job no longer holds the case: the inspection can be asked for again. */
export const releaseCancelledInspection = defineConsumer({
  name: "collections.dispute_inspection_cancelled",
  module: "collections",
  event: workOrderStatusChanged,
  async handle(ctx, e) {
    if (e.to !== "cancelled" || e.kind !== "dispute_inspection") return;
    const [row] = await ctx.tx.select().from(disputeCase).where(eq(disputeCase.workOrderId, e.workOrderId));
    if (!row || !isOpenDispute(row.status)) return;
    const locked = await getDispute(ctx.tx, row.id, true);
    if (locked.workOrderId !== e.workOrderId) return;
    await step(systemEnv(ctx.tx, ctx.organizationId), locked, { kind: "noted", to: locked.status, note: `Inspection job ${e.code} was cancelled`, data: { workOrderId: e.workOrderId }, set: { workOrderId: null, workOrderCode: null } });
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Deciding

export const decideInput = z.object({
  eventId: z.uuid().optional(),
  outcome: z.enum(DISPUTE_OUTCOMES),
  /** What the rebate is taken from; defaults to the case's bill. `linePosition` names one charge of it. */
  basis: z.object({ documentId: z.uuid().optional(), linePosition: z.number().int().min(0).optional() }).optional(),
  /** An amount or a percent of the basis; none means the whole basis for an upheld dispute. */
  rebate: rebateRequestSchema.optional(),
  /** A K-05 reason code for a rebate; required when money is involved. */
  reasonCode: z.string().trim().min(1).max(40).optional(),
  note: z.string().trim().min(1, "Say why").max(2000),
});
export type DecideInput = z.infer<typeof decideInput>;

export type DecideResult =
  | { status: "closed"; dispute: DisputeRow }
  | { status: "pending_approval"; dispute: DisputeRow; approvalId: string; rebateAmount: bigint }
  | { status: "replayed"; dispute: DisputeRow };

/**
 * Records the outcome. A rejection closes the case. Upheld or partly asks for the rebate's approval (K-05, default two
 * levels); the credit note is posted by the approval's outcome consumer, never here.
 */
export async function decideDispute(env: UserActionEnv, id: string, rawInput: DecideInput): Promise<DecideResult> {
  const input = decideInput.parse(rawInput);
  const { tx } = env;
  if (input.eventId) {
    const [seen] = await tx.select().from(disputeEvent).where(eq(disputeEvent.id, input.eventId));
    if (seen) {
      if (seen.disputeId !== id || (seen.kind !== "closed" && seen.kind !== "rebate_proposed")) throw refuse("That id was used for another step", "CONFLICT");
      return { status: "replayed", dispute: await getDispute(tx, id) };
    }
  }
  const row = await getDispute(tx, id, true);
  if (row.status !== "open") throw refuse(row.status === "pending_approval" ? "A rebate is already waiting for approval" : `The dispute is ${row.status}`);
  if (inspectionPending(row, await disputeEvents(tx, id))) throw refuse("The inspection has no finding yet; wait for the job or record the finding first");

  if (input.outcome === "rejected") {
    const verdict = computeRebate({ outcome: "rejected", basis: 0n, request: input.rebate, policy: (await readSetting(tx, disputesSetting)).value });
    if (!verdict.ok) throw refuse(verdict.problem, "BAD_REQUEST");
    const next = await step(env, row, { id: input.eventId, kind: "closed", to: "closed", note: input.note, data: { outcome: "rejected" }, set: { outcome: "rejected" } });
    await env.publish(disputeDecided, { disputeId: row.id, reference: row.reference, accountId: row.accountId, outcome: "rejected", rebateAmount: "0" });
    await env.publish(disputeClosed, { disputeId: row.id, reference: row.reference, accountId: row.accountId, status: "closed", outcome: "rejected", rebateAmount: null, creditDocumentId: null });
    return { status: "closed", dispute: next };
  }

  const documentId = input.basis?.documentId ?? row.billDocumentId;
  if (!documentId) throw refuse("Name the bill the rebate is taken from", "BAD_REQUEST");
  const bill = await billFacts(tx, documentId);
  if (!bill || bill.accountId !== row.accountId) throw refuse("That bill is not on this account", "BAD_REQUEST");
  if (bill.kind !== "invoice" && bill.kind !== "debit_note") throw refuse("A rebate is taken from an invoice or a debit note", "BAD_REQUEST");
  if (bill.voided) throw refuse("That bill has been voided", "BAD_REQUEST");
  let basis = bill.total;
  let basisLabel = `bill ${bill.number}`;
  if (input.basis?.linePosition !== undefined) {
    const line = bill.lines.find((l) => l.position === input.basis!.linePosition);
    if (!line) throw refuse("That bill has no such line", "BAD_REQUEST");
    basis = line.amount;
    basisLabel = `${line.description} on bill ${bill.number}`;
  }
  const verdict = computeRebate({ outcome: input.outcome as DisputeOutcome, basis, request: input.rebate, policy: (await readSetting(tx, disputesSetting)).value });
  if (!verdict.ok) throw refuse(verdict.problem, "BAD_REQUEST");
  if (!input.reasonCode) throw refuse("Choose a reason for the rebate", "BAD_REQUEST");

  const request = await requestApproval(tx, env.organizationId, disputeRebateApproval, {
    subjectRef: `dispute:${row.id}`,
    title: `Rebate for dispute ${row.reference}: ${basisLabel}`,
    amount: verdict.amount,
    reasonCode: input.reasonCode,
    note: input.note,
    payload: { disputeId: row.id, outcome: input.outcome, amount: verdict.amount.toString(), billDocumentId: bill.id, basisLabel },
    requestedByUserId: env.actor.userId,
  });
  const next = await step(env, row, {
    id: input.eventId,
    kind: "rebate_proposed",
    to: "pending_approval",
    note: input.note,
    data: { outcome: input.outcome, amount: verdict.amount.toString(), billDocumentId: bill.id, basisLabel, approvalId: request.id, reasonCode: input.reasonCode },
    set: { approvalId: request.id, rebateAmount: verdict.amount },
  });
  return { status: "pending_approval", dispute: next, approvalId: request.id, rebateAmount: verdict.amount };
}

const storedProposal = z.object({ disputeId: z.uuid(), outcome: z.enum(["upheld", "partly"]), amount: z.string().regex(/^\d+$/), billDocumentId: z.uuid(), basisLabel: z.string() });

/** The outcome of the rebate's K-05 request: the last level approving posts it; a rejection returns the case to open. */
export async function applyRebateDecision(env: ActionEnv, decided: { requestId: string; outcome: "approved" | "rejected" | "cancelled"; payload: Record<string, unknown> }) {
  const proposal = storedProposal.safeParse(decided.payload);
  if (!proposal.success) return;
  const [found] = await env.tx.select().from(disputeCase).where(eq(disputeCase.id, proposal.data.disputeId));
  if (!found) return;
  const row = await getDispute(env.tx, found.id, true);
  // Replays and stale requests do nothing: only the case's current pending request counts.
  if (row.status !== "pending_approval" || row.approvalId !== decided.requestId) return;
  if (decided.outcome !== "approved") {
    await step(env, row, { kind: "rebate_rejected", to: "open", note: `The rebate was ${decided.outcome === "rejected" ? "rejected" : "withdrawn"} by the approvers`, data: { approvalId: decided.requestId }, set: { approvalId: null, rebateAmount: null } });
    return;
  }
  const approved = await step(env, row, { kind: "rebate_approved", to: "approved", data: { approvalId: decided.requestId } });
  await env.publish(disputeDecided, { disputeId: row.id, reference: row.reference, accountId: row.accountId, outcome: proposal.data.outcome, rebateAmount: proposal.data.amount });
  await postRebate(env, approved);
}

/** Posts the approved rebate to Billing as a credit note. Failure leaves the case approved and raises a visible exception. */
export async function postRebate(env: ActionEnv, row: DisputeRow): Promise<{ posted: true; documentId: string; number: string } | { posted: false; error: string }> {
  const proposed = (await disputeEvents(env.tx, row.id)).filter((e) => e.kind === "rebate_proposed").at(-1);
  const data = storedProposal.omit({ disputeId: true }).safeParse(proposed?.data);
  if (row.status !== "approved" || !row.approvalId || row.rebateAmount === null || !data.success) throw refuse("There is no approved rebate to post");
  const policy = (await readSetting(env.tx, disputesSetting)).value;
  const approvalId = row.approvalId;
  try {
    const credit = await env.tx.transaction((sp) =>
      postApprovedCredit(
        { ...env, tx: sp as unknown as Transaction },
        {
          idempotencyKey: `dispute-rebate:${approvalId}`,
          accountId: row.accountId,
          approvalId,
          approvalKind: DISPUTE_REBATE_KIND,
          approvalSubject: `dispute:${row.id}`,
          amount: row.rebateAmount!,
          relatedDocumentId: data.data.billDocumentId,
          invoiceTypeCode: policy.rebate.invoiceTypeCode ?? undefined,
          description: `Rebate: dispute ${row.reference}, ${data.data.basisLabel}`,
          note: `Dispute ${row.reference} ${data.data.outcome === "upheld" ? "upheld" : "partly upheld"}`,
        },
      ),
    );
    await resolveByDedupeKey(env.tx, `dispute_rebate:${row.id}`, "The rebate was posted");
    await step(env, row, {
      kind: "rebate_posted",
      to: "closed",
      data: { documentId: credit.documentId, number: credit.number, amount: row.rebateAmount.toString() },
      set: { outcome: data.data.outcome, creditDocumentId: credit.documentId, creditNumber: credit.number },
    });
    await env.publish(disputeClosed, { disputeId: row.id, reference: row.reference, accountId: row.accountId, status: "closed", outcome: data.data.outcome, rebateAmount: row.rebateAmount.toString(), creditDocumentId: credit.documentId });
    return { posted: true, documentId: credit.documentId, number: credit.number };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await step(env, row, { kind: "rebate_failed", to: "approved", note: message.slice(0, 500), data: { approvalId } });
    await raiseException(env.tx, env.organizationId, {
      type: "DISPUTE_REBATE_FAILED",
      source: "collections",
      title: `The approved rebate for dispute ${row.reference} could not be posted`,
      detail: `${message}. Fix the cause (for example the bill was voided or credited meanwhile) and retry the posting from the dispute.`,
      subject: { kind: "dispute", ref: row.id },
      ownerUserId: row.openedByUserId,
      dedupeKey: `dispute_rebate:${row.id}`,
    });
    return { posted: false, error: message };
  }
}

/** The consumer of the rebate approval's outcome (registered by `registerKernel`). */
export const applyRebateOutcome = defineApprovalConsumer(disputeRebateApproval, "collections.apply_dispute_rebate_decision", async (ctx, decided) => {
  await applyRebateDecision(systemEnv(ctx.tx, ctx.organizationId), decided);
});

/** Posts an approved rebate again after a failure (the posting key is the approval's, so a repeat never credits twice). */
export async function retryRebate(env: UserActionEnv, id: string) {
  const row = await getDispute(env.tx, id, true);
  if (row.status !== "approved") throw refuse(row.status === "closed" ? "The rebate is already posted" : `The dispute is ${row.status}; there is no approved rebate to post`);
  return postRebate(env, row);
}
