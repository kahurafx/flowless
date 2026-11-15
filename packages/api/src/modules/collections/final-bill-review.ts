import type { Transaction } from "@flowless/db";
import { serviceRequest } from "@flowless/db/schema/collections";
import { finalBillRecommendation, FINAL_BILL_RECOMMENDATION_LABELS, startOfDayIn, type FinalBillRecommendation, type ReviewPendingStatus } from "@flowless/shared-types";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { openExceptionsByKey } from "../../kernel/exception-store";
import { regionalSetting } from "../../kernel/regional";
import { accountRefsById, serviceCommandsBetween, serviceJobCommandId, servicePointsOf, type ServiceCommandFact, type Viewer } from "../accounts";
import { finalBillFactsForEvents, finalHistoryAvailable, overdueArrears, reconnectionCasesFor } from "../billing";
import { consistencyKey, installedAtServicePoints, removedAtServicePoints } from "../inventory";
import { readingById } from "../metering";
import { todayOf } from "./common";
import { exclusionsFor } from "./exclusions";

/*
 * The month-open review of disconnections and pending final bills (B-12). Read only: it composes, through the
 * published interfaces only, what the office needs to decide whether to issue or skip each final bill:
 *  - Accounts: the period's `disconnect_service` commands (the backbone: a disconnection billed at once, recorded
 *    by the office or applied from a work order has no queue item), and the reconnections after them.
 *  - Billing: the queue item and the final bill per disconnection event, the illegal-consumption case a reconnection
 *    opened, and the arrears.
 *  - Metering (while licensed): the final reading's status. Inventory (while licensed): the meter taken off, the unit
 *    still installed, open METER_CONSISTENCY exceptions. Work Orders: only through Collections' own service requests.
 *  - Collections' own exclusions: open dispute, open reading disagreement (Metering), pending payment claim (Payments).
 * An unlicensed module changes nothing but leaves its facts null (NF-31). Scope (K-03) is Accounts' command filter.
 * The advice is the pure `finalBillRecommendation`.
 */

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
export const PAGE_SCAN = 100;
const MAX_SCANS = 5;

export const reviewStatuses = ["pending", "issued", "skipped", "superseded", "unqueued"] as const;

export const reviewInput = z.object({
  /** "YYYY-MM": disconnections that happened in this month (organization time zone). */
  period: z.string().regex(PERIOD),
  /** The queue item's state; `unqueued` = never waited in the queue (billed at once, applied from a job, ...). */
  status: z.enum(reviewStatuses).optional(),
  /** Why the final bill waited. */
  reason: z.enum(["review_mode", "reading_blocked", "held_bill", "no_dial", "other"]).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});
export type ReviewInput = z.infer<typeof reviewInput>;

const nextMonth = (period: string) => {
  const [y, m] = period.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
};

export const encodeCursor = (c: { occurredAt: Date; id: string }) => Buffer.from(JSON.stringify({ t: c.occurredAt.toISOString(), id: c.id })).toString("base64url");
export function decodeCursor(raw: string | undefined): { occurredAt: Date; id: string } | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString()) as { t?: string; id?: string };
    const at = new Date(v.t ?? "");
    return v.id && !Number.isNaN(at.getTime()) ? { occurredAt: at, id: v.id } : null;
  } catch {
    return null;
  }
}

export interface FinalBillReviewRow {
  eventId: string;
  occurredAt: Date;
  actorUserId: string | null;
  source: string;
  reason: string;
  reasonCode: string | null;
  account: { id: string; number: string; customerName: string } | null;
  servicePointId: string | null;
  workOrder: { id: string; code: string | null } | null;
  /** The final dial (queue item, else the bill) and the final reading's state in Metering. */
  dial: number | null;
  reading: { id: string; status: "accepted" | "blocked"; value: number } | null;
  readingStatus: "accepted" | "blocked" | "none";
  pending: { id: string; status: ReviewPendingStatus; reason: string; detail: string | null; raisedAt: Date; closedAt: Date | null; closedNote: string | null } | null;
  bill: { documentId: string; number: string; total: bigint; issuedAt: Date; reversed: boolean } | null;
  flags: { openDisputes: { id: string; reference: string }[]; openDisagreement: boolean; pendingClaim: boolean };
  reconnected: { at: Date; commandId: string; foundDial: number | null; finalDial: number | null; case: { id: string; status: "open" | "resolved" } | null } | null;
  /** Billing can read reading history for this account (Metering licensed and a meter installed); without it an issue only sets a baseline and closes the item with no bill. */
  historyAvailable: boolean;
  /** Null while Inventory is not licensed. */
  meter: { removed: { serial: string; removedAt: Date; status: string } | null; stillInstalled: string | null; consistencyOpen: boolean } | null;
  arrears: { balance: bigint; overdue: bigint };
  recommendation: FinalBillRecommendation;
  recommendationLabel: string;
}

export interface FinalBillReview {
  period: string;
  rows: FinalBillReviewRow[];
  nextCursor: string | null;
  /** Which optional facts were checked (a module that is not licensed is not asked). */
  checked: { metering: boolean; inventory: boolean; workOrders: boolean };
}

const statusOfRow = (r: Pick<FinalBillReviewRow, "pending">): (typeof reviewStatuses)[number] => r.pending?.status ?? "unqueued";

export async function finalBillReview(tx: Transaction, viewer: Viewer, input: ReviewInput): Promise<FinalBillReview> {
  const tz = (await readSetting(tx, regionalSetting)).value.timeZone;
  const from = startOfDayIn(`${input.period}-01`, tz);
  const to = startOfDayIn(`${nextMonth(input.period)}-01`, tz);
  const licensed = await loadEntitlements(tx);
  const checked = { metering: licensed.includes("metering"), inventory: licensed.includes("inventory"), workOrders: licensed.includes("work-orders") };
  const today = await todayOf(tx);

  const rows: FinalBillReviewRow[] = [];
  let cursor = decodeCursor(input.cursor);
  let exhausted = false;
  let last: { occurredAt: Date; id: string } | null = null;
  for (let scans = 0; scans < MAX_SCANS && rows.length < input.limit && !exhausted; scans++) {
    const commands = await serviceCommandsBetween(tx, viewer, { from, to, kinds: ["disconnect_service"], after: cursor, limit: PAGE_SCAN });
    if (commands.length < PAGE_SCAN) exhausted = true;
    if (commands.length === 0) break;
    const built = await buildRows(tx, viewer, commands, { today, checked });
    for (const row of built) {
      last = { occurredAt: row.occurredAt, id: row.eventId };
      if (input.status && statusOfRow(row) !== input.status) continue;
      if (input.reason && row.pending?.reason !== input.reason) continue;
      rows.push(row);
      if (rows.length >= input.limit) break;
    }
    const tail = commands[commands.length - 1]!;
    cursor = { occurredAt: tail.occurredAt, id: tail.id };
    // The page filled before the scan page ended: continue after the last row handed out.
    if (rows.length >= input.limit && last && last.id !== tail.id) {
      cursor = last;
      exhausted = false;
    }
  }
  return { period: input.period, rows, nextCursor: exhausted ? null : cursor ? encodeCursor(cursor) : null, checked };
}

async function buildRows(
  tx: Transaction,
  viewer: Viewer,
  commands: ServiceCommandFact[],
  ctx: { today: string; checked: FinalBillReview["checked"] },
): Promise<FinalBillReviewRow[]> {
  const accountIds = [...new Set(commands.map((c) => c.accountId))];
  const eventIds = commands.map((c) => c.id);
  const earliest = commands.reduce((min, c) => (c.occurredAt < min ? c.occurredAt : min), commands[0]!.occurredAt);

  const [facts, refs, reconnects, exclusions, arrears] = await Promise.all([
    finalBillFactsForEvents(tx, eventIds),
    accountRefsById(tx, accountIds),
    serviceCommandsBetween(tx, viewer, { from: earliest, kinds: ["reconnect_service"], accountIds, limit: 5000 }),
    exclusionsFor(tx, accountIds, ctx.today),
    overdueArrears(tx, { asOf: ctx.today, accountIds }),
  ]);
  const reconnectCases = await reconnectionCasesFor(tx, reconnects.map((r) => r.id));
  const arrearsBy = new Map(arrears.map((a) => [a.accountId, a]));

  // Work order links come from Collections' own service requests (a job's command id is derived from its id).
  const workOrderByCommand = new Map<string, { id: string; code: string | null }>();
  const requests = await tx
    .select({ id: serviceRequest.workOrderId, code: serviceRequest.workOrderCode })
    .from(serviceRequest)
    .where(and(inArray(serviceRequest.accountId, accountIds), eq(serviceRequest.kind, "disconnection"), isNotNull(serviceRequest.workOrderId)));
  for (const r of requests) if (r.id) workOrderByCommand.set(serviceJobCommandId(r.id), { id: r.id, code: r.code });

  // The service point: the queue item's, else the account's first one in use.
  const pointOf = new Map<string, string | null>();
  for (const accountId of accountIds) pointOf.set(accountId, (await servicePointsOf(tx, accountId))[0]?.servicePointId ?? null);
  const pointFor = (c: ServiceCommandFact) => facts.get(c.id)?.pending?.servicePointId ?? pointOf.get(c.accountId) ?? null;
  const servicePointIds = [...new Set(commands.flatMap((c) => pointFor(c) ?? []))];

  const removed = ctx.checked.inventory ? new Map((await removedAtServicePoints(tx, servicePointIds, earliest)).map((r) => [r.servicePointId, r])) : null;
  const installed = ctx.checked.inventory ? new Map((await installedAtServicePoints(tx, servicePointIds)).map((r) => [r.servicePointId, r.serial])) : null;
  const consistency = ctx.checked.inventory
    ? await openExceptionsByKey(tx, servicePointIds.flatMap((sp) => [consistencyKey("disconnected_meter_installed", sp), consistencyKey("custody_mismatch", sp)]))
    : null;

  const out: FinalBillReviewRow[] = [];
  for (const c of commands) {
    const fact = facts.get(c.id)!;
    const pending = fact.pending;
    const ref = refs.get(c.accountId);
    const sp = pointFor(c);
    const reconnect = reconnects.find((r) => r.accountId === c.accountId && r.occurredAt.getTime() >= c.occurredAt.getTime());
    const reconnectCase = reconnect ? (reconnectCases.get(reconnect.id) ?? null) : null;

    let reading: FinalBillReviewRow["reading"] = null;
    if (ctx.checked.metering) {
      const view = await readingById(tx, pending?.readingId ?? fact.derivedReadingId);
      if (view) reading = { id: view.id, status: view.cleared && view.status === "valid" ? "accepted" : "blocked", value: view.value };
    }
    const dial = pending?.dial ?? fact.bill?.finalDial ?? reading?.value ?? null;
    const exclusion = exclusions.get(c.accountId) ?? [];
    const flags = {
      openDisputes: exclusion.filter((e) => e.reason === "open_dispute").map((e) => ({ id: e.ref ?? "", reference: e.detail.replace(/^Open dispute /, "") })),
      openDisagreement: exclusion.some((e) => e.reason === "open_reading_disagreement"),
      pendingClaim: exclusion.some((e) => e.reason === "pending_payment_claim"),
    };
    const meter = removed && installed && consistency
      ? {
          removed: sp && removed.get(sp) && removed.get(sp)!.removedAt >= c.occurredAt ? { serial: removed.get(sp)!.serial, removedAt: removed.get(sp)!.removedAt, status: removed.get(sp)!.status } : null,
          stillInstalled: sp ? (installed.get(sp) ?? null) : null,
          consistencyOpen: !!sp && (consistency.has(consistencyKey("disconnected_meter_installed", sp)) || consistency.has(consistencyKey("custody_mismatch", sp))),
        }
      : null;
    // Billing prices from what was recorded at the disconnection (B-12): the meter installed THEN, removed since or not, with
    // an earlier cleared routine reading to count from. The same history `billFinal` reads.
    const historyAvailable = ctx.checked.metering && !!sp && (await finalHistoryAvailable(tx, sp, c.occurredAt));
    const billedLive = !!fact.bill && !fact.bill.reversed;
    const recommendation = finalBillRecommendation({
      pendingStatus: pending?.status ?? null,
      pendingReason: pending?.reason ?? null,
      billed: billedLive,
      hasDial: dial !== null,
      readingStatus: reading?.status ?? "none",
      openDispute: flags.openDisputes.length > 0,
      openDisagreement: flags.openDisagreement,
      pendingClaim: flags.pendingClaim,
      reconnected: !!reconnect,
      meterConsistencyOpen: meter?.consistencyOpen ?? false,
      historyAvailable,
    });
    const owed = arrearsBy.get(c.accountId);
    out.push({
      eventId: c.id,
      occurredAt: c.occurredAt,
      actorUserId: c.actorUserId,
      source: c.source,
      reason: c.reason,
      reasonCode: c.reasonCode,
      account: ref ? { id: c.accountId, number: ref.number, customerName: ref.customerName } : null,
      servicePointId: sp,
      workOrder: workOrderByCommand.get(c.id) ?? null,
      dial,
      reading,
      readingStatus: reading?.status ?? "none",
      pending: pending ? { id: pending.id, status: pending.status, reason: pending.reason, detail: pending.detail, raisedAt: pending.createdAt, closedAt: pending.closedAt, closedNote: pending.closedNote } : null,
      bill: fact.bill ? { documentId: fact.bill.documentId, number: fact.bill.number, total: fact.bill.total, issuedAt: fact.bill.issuedAt, reversed: fact.bill.reversed } : null,
      flags,
      reconnected: reconnect ? { at: reconnect.occurredAt, commandId: reconnect.id, foundDial: reconnectCase?.foundDial ?? null, finalDial: reconnectCase?.finalDial ?? null, case: reconnectCase ? { id: reconnectCase.caseId, status: reconnectCase.status } : null } : null,
      historyAvailable,
      meter,
      arrears: { balance: owed?.balance ?? 0n, overdue: owed ? owed.nativeOverdue + owed.importedBalance : 0n },
      recommendation,
      recommendationLabel: FINAL_BILL_RECOMMENDATION_LABELS[recommendation],
    });
  }
  return out;
}
