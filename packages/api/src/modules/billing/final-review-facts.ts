import type { Transaction } from "@flowless/db";
import { document, documentLine, finalBillPending as pendingLog, revenueCase } from "@flowless/db/schema/billing";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { readSetting } from "../../kernel/config-store";
import { regionalSetting } from "../../kernel/regional";
import { meterInstalledAt, readingsFor } from "../metering";
import { derivedId } from "./derived-id";
import { finalKey } from "./final";
import { present, type PendingView } from "./final-queue";
import { finalHistory, periodOfInstant, type RunReading } from "./run-input";

/*
 * Billing's published read for Collections' month-open review of disconnections (B-12): per disconnection event id,
 * the pending queue item (if the final bill waited), the final bill document (if one exists and its reversal state)
 * and the id the final reading would carry. Also the illegal-consumption cases a reconnection opened. Batched: a
 * handful of statements whatever the page size. Read only; the actions are `billing.finalBills.*`.
 */

export interface FinalBillDocumentFact {
  documentId: string;
  number: string;
  total: bigint;
  issuedAt: Date;
  periodTo: string | null;
  /** The dial the bill recorded as the final reading, when it did. */
  finalDial: number | null;
  /** A later document reverses it. */
  reversed: boolean;
}

export interface FinalBillEventFact {
  eventId: string;
  pending: PendingView | null;
  bill: FinalBillDocumentFact | null;
  /** The Metering reading id of the atomic path (`final-reading:<event>`); the queue item may name another. */
  derivedReadingId: string;
}

const ids = (list: readonly string[]) => sql.join(list.map((i) => sql`${i}`), sql`, `);

export async function finalBillFactsForEvents(tx: Transaction, eventIds: readonly string[]): Promise<Map<string, FinalBillEventFact>> {
  const out = new Map<string, FinalBillEventFact>();
  if (eventIds.length === 0) return out;
  const unique = [...new Set(eventIds)];

  const logRows = await tx.select().from(pendingLog).where(inArray(pendingLog.disconnectionEventId, unique)).orderBy(asc(pendingLog.seq));
  const byPending = new Map<string, (typeof logRows)[number][]>();
  for (const r of logRows) byPending.set(r.pendingId, [...(byPending.get(r.pendingId) ?? []), r]);
  const pendingByEvent = new Map<string, PendingView>();
  for (const rows of byPending.values()) {
    if (!rows.some((r) => r.event === "pending")) continue;
    const view = present(rows);
    pendingByEvent.set(view.disconnectionEventId, view);
  }

  const docs = await tx
    .select({ id: document.id, number: document.number, total: document.total, createdAt: document.createdAt, periodTo: document.periodTo, key: document.idempotencyKey, reversed: sql<boolean>`exists (select 1 from billing.document r where r.reverses_document_id = ${document.id})` })
    .from(document)
    .where(and(eq(document.finalBill, true), inArray(document.idempotencyKey, unique.map(finalKey))));
  const dials = new Map<string, number>();
  if (docs.length) {
    const lines = await tx.select({ documentId: documentLine.documentId, calculation: documentLine.calculation }).from(documentLine).where(inArray(documentLine.documentId, docs.map((d) => d.id)));
    for (const l of lines) {
      const dial = (l.calculation as { finalDial?: unknown } | null)?.finalDial;
      if (typeof dial === "number" && !dials.has(l.documentId)) dials.set(l.documentId, dial);
    }
  }
  const billByKey = new Map(docs.map((d) => [d.key, d]));

  for (const eventId of unique) {
    const d = billByKey.get(finalKey(eventId));
    out.set(eventId, {
      eventId,
      pending: pendingByEvent.get(eventId) ?? null,
      bill: d ? { documentId: d.id, number: d.number, total: d.total, issuedAt: d.createdAt, periodTo: d.periodTo, finalDial: dials.get(d.id) ?? null, reversed: Boolean(d.reversed) } : null,
      derivedReadingId: derivedId(`final-reading:${eventId}`),
    });
  }
  return out;
}

export interface ReconnectionCaseFact {
  reconnectionId: string;
  caseId: string;
  status: "open" | "resolved";
  /** The dial found at reconnection and the final dial it was compared with. */
  foundDial: number | null;
  finalDial: number | null;
  movedBy: number | null;
}

/** The illegal-consumption cases opened by these reconnections (case data carries `reconnectionId`). */
export async function reconnectionCasesFor(tx: Transaction, reconnectionIds: readonly string[]): Promise<Map<string, ReconnectionCaseFact>> {
  const out = new Map<string, ReconnectionCaseFact>();
  if (reconnectionIds.length === 0) return out;
  const rows = await tx
    .select({
      caseId: revenueCase.caseId,
      data: revenueCase.data,
      resolved: sql<boolean>`exists (select 1 from billing.revenue_case r where r.case_id = ${revenueCase.caseId} and r.event = 'resolved')`,
    })
    .from(revenueCase)
    .where(and(eq(revenueCase.event, "opened"), eq(revenueCase.kind, "illegal_consumption"), sql`${revenueCase.data}->>'reconnectionId' in (${ids(reconnectionIds)})`));
  for (const r of rows) {
    const data = (r.data ?? {}) as { reconnectionId?: string; foundDial?: number; finalDial?: number; movedBy?: number };
    if (!data.reconnectionId) continue;
    out.set(data.reconnectionId, { reconnectionId: data.reconnectionId, caseId: r.caseId, status: r.resolved ? "resolved" : "open", foundDial: data.foundDial ?? null, finalDial: data.finalDial ?? null, movedBy: data.movedBy ?? null });
  }
  return out;
}

/**
 * Whether a final bill for a disconnection at `at` can be priced from Metering (B-12): the customer meter installed at that
 * instant (taken off since or not) has an earlier cleared routine reading, or else its own initial reading (the owner's baseline), to count the units from. This is the same history
 * `billFinal` reads, so the review never offers Issue for a row that would close with no bill. Metering must be licensed
 * (the caller checks); false when no meter was installed then.
 */
export async function finalHistoryAvailable(tx: Transaction, servicePointId: string, at: Date): Promise<boolean> {
  const meter = await meterInstalledAt(tx, servicePointId, at);
  if (!meter) return false;
  const tz = (await readSetting(tx, regionalSetting)).value.timeZone;
  const views = await readingsFor(tx, { servicePointId, to: at, validOnly: true, actualOnly: true, limit: 200 });
  const run: RunReading[] = views.map((v) => ({ id: v.id, meterId: v.meterId, value: v.value, readAt: v.readAt, recordedAt: v.recordedAt, purpose: v.purpose, kind: v.kind, status: v.status, cleared: v.cleared, rolloverConfirmed: v.rolloverConfirmed, replacesReadingId: v.replacesReadingId, dialDigits: v.dialDigits }));
  return finalHistory(run, meter.meterId, periodOfInstant(at, tz), tz).length > 0;
}
