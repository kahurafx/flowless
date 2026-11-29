import type { Transaction } from "@flowless/db";
import { balanceRun } from "@flowless/db/schema/nrw";
import { todayIn } from "@flowless/shared-types";
import { and, gte, lte, sql } from "drizzle-orm";
import { defineConsumer } from "../../kernel/events";
import { readSetting } from "../../kernel/config-store";
import { enqueueJob } from "../../kernel/jobs";
import { regionalSetting } from "../../kernel/regional";
import { documentIssued, documentReversed } from "../billing";
import { defaultWindow } from "./balance";
import { computeJob } from "./jobs";
import { nrwWindowsSetting } from "./settings";

/*
 * R-01: Billing's documents change the units it reports for a window (B-10, B-14). NRW queues a recompute (a job, `nrw.compute`
 * with the window) of the windows it has ALREADY computed that overlap the document's span:
 *  - a correction note, a re-bill or a reversal: at once, one job per event and window (the key is the event id), so a second
 *    correction the same day is never swallowed;
 *  - any other issued document that can change an older window: its span covers more than one calendar month (an actual bill
 *    truing up estimates, a bill after a skipped month) or ends before the latest window starts (a month billed late). A billing
 *    run issues thousands, so these are grouped: one job per window and clock hour, run when that hour ends. An ordinary
 *    single-month bill that reaches the latest window or later queues nothing.
 * The computation appends a new run only if the inputs differ from the newest run, so a document that changes no units leaves the
 * history alone. NRW reads only its own runs here; the event carries the span. A retry or a replay queues nothing twice.
 * Unlicensed NRW: the consumer is skipped (NF-31); unlicensed Billing publishes nothing.
 */

/** Windows with a computed run that overlap the dates, one entry per distinct window with the DMAs that have a run in it. */
export async function computedWindowsOverlapping(tx: Transaction, from: string, to: string): Promise<{ from: string; to: string; dmaIds: string[] }[]> {
  const rows = await tx
    .selectDistinct({ dmaId: balanceRun.dmaId, from: balanceRun.windowFrom, to: balanceRun.windowTo })
    .from(balanceRun)
    .where(and(lte(balanceRun.windowFrom, to), gte(balanceRun.windowTo, from)));
  const byWindow = new Map<string, { from: string; to: string; dmaIds: string[] }>();
  for (const r of rows) {
    const key = `${r.from}:${r.to}`;
    const w = byWindow.get(key) ?? { from: r.from, to: r.to, dmaIds: [] };
    w.dmaIds.push(r.dmaId);
    byWindow.set(key, w);
  }
  return [...byWindow.values()].map((w) => ({ ...w, dmaIds: w.dmaIds.sort() }));
}

type Span = { periodFrom: string; periodTo: string };

const todayOf = async (tx: Transaction) => todayIn((await readSetting(tx, regionalSetting)).value.timeZone);

async function queueRecompute(tx: Transaction, organizationId: string, eventId: string, span: { periodFrom: string | null; periodTo: string | null }) {
  if (!span.periodFrom || !span.periodTo) return;
  const windows = await computedWindowsOverlapping(tx, span.periodFrom, span.periodTo);
  if (windows.length === 0) return;
  // `day` is TODAY (the job checks overdue bulk readings as of it, so an old window must not make them look resolved); the window is
  // only the window, and only the DMAs that already have a run in it are recomputed.
  const day = await todayOf(tx);
  for (const w of windows) {
    await enqueueJob(tx, organizationId, computeJob, { day, compute: false, window: w }, { idempotencyKey: `nrw.recompute:${eventId}:${w.from}:${w.to}` });
  }
}

/**
 * The grouped form: one job per window and clock hour, run at the end of that hour. The hour is the one in which the event is
 * HANDLED, read from the database clock that also claims jobs, so every document sharing a key was committed before the job can
 * run, however late the outbox is. A later event does not update the first one's payload, so the job itself finds the window's
 * DMAs and today when it runs (`computedDmas`).
 */
async function queueGroupedRecompute(tx: Transaction, organizationId: string, span: Span) {
  const windows = await computedWindowsOverlapping(tx, span.periodFrom, span.periodTo);
  if (windows.length === 0) return;
  const day = await todayOf(tx);
  const [clock] = await tx.execute<{ ends: string }>(sql`select extract(epoch from date_trunc('hour', clock_timestamp(), 'UTC') + interval '1 hour')::bigint as ends`);
  const runAt = new Date(Number(clock!.ends) * 1000);
  for (const { from, to } of windows) {
    await enqueueJob(tx, organizationId, computeJob, { day, compute: false, window: { from, to, computedDmas: true } }, { runAt, idempotencyKey: `nrw.recompute:hour:${runAt.toISOString()}:${from}:${to}` });
  }
}

/** The span covers more than one calendar month, or ends before the latest window starts. */
async function reachesOlderWindow(tx: Transaction, span: Span) {
  if (span.periodFrom.slice(0, 7) < span.periodTo.slice(0, 7)) return true;
  const { defaultDays } = (await readSetting(tx, nrwWindowsSetting)).value;
  return span.periodTo < defaultWindow(await todayOf(tx), defaultDays).from;
}

/** A correction note or a re-bill is queued at once; any other issued document only when it reaches an older window, grouped by hour. */
export const recomputeOnDocumentIssued = defineConsumer({
  name: "nrw.recompute_on_document_issued",
  module: "nrw",
  event: documentIssued,
  async handle(ctx, e) {
    if (ctx.replay) return;
    if (e.relatedDocumentId || e.replacesDocumentId) return queueRecompute(ctx.tx, ctx.organizationId, ctx.eventId, e);
    if (!e.periodFrom || !e.periodTo) return;
    const span = { periodFrom: e.periodFrom, periodTo: e.periodTo };
    if (await reachesOlderWindow(ctx.tx, span)) await queueGroupedRecompute(ctx.tx, ctx.organizationId, span);
  },
});

/** A voided document (an invoice, or a correction note taken back). */
export const recomputeOnDocumentReversed = defineConsumer({
  name: "nrw.recompute_on_document_reversed",
  module: "nrw",
  event: documentReversed,
  async handle(ctx, e) {
    if (ctx.replay) return;
    await queueRecompute(ctx.tx, ctx.organizationId, ctx.eventId, e);
  },
});
