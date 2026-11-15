import type { Transaction } from "@flowless/db";
import { balanceRun } from "@flowless/db/schema/nrw";
import { todayIn } from "@flowless/shared-types";
import { and, gte, lte } from "drizzle-orm";
import { defineConsumer } from "../../kernel/events";
import { readSetting } from "../../kernel/config-store";
import { enqueueJob } from "../../kernel/jobs";
import { regionalSetting } from "../../kernel/regional";
import { documentIssued, documentReversed } from "../billing";
import { computeJob } from "./jobs";

/*
 * R-01: a correction changes the units Billing reports for a window (B-14). When Billing issues a correction note, a re-bill or a
 * reversal whose span overlaps a window NRW has already computed, NRW queues a recompute of that window (a job, `nrw.compute` with
 * the window). The computation appends a new run only if the inputs differ from the newest run, so a note that changes no units
 * (a manual credit note) costs one read and leaves the history alone. NRW reads only its own runs here; the event carries the
 * span. One job per event and window (the key is the event id), so a retry or a replay queues nothing twice, and a second correction
 * the same day is never swallowed. Unlicensed NRW: the consumer is skipped (NF-31); unlicensed Billing publishes nothing.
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

async function queueRecompute(tx: Transaction, organizationId: string, eventId: string, span: { periodFrom: string | null; periodTo: string | null }) {
  if (!span.periodFrom || !span.periodTo) return;
  const windows = await computedWindowsOverlapping(tx, span.periodFrom, span.periodTo);
  if (windows.length === 0) return;
  // `day` is TODAY (the job checks overdue bulk readings as of it, so an old window must not make them look resolved); the window is
  // only the window, and only the DMAs that already have a run in it are recomputed.
  const day = todayIn((await readSetting(tx, regionalSetting)).value.timeZone);
  for (const w of windows) {
    await enqueueJob(tx, organizationId, computeJob, { day, compute: false, window: w }, { idempotencyKey: `nrw.recompute:${eventId}:${w.from}:${w.to}` });
  }
}

/** A correction or other note against an invoice, or a re-bill. A plain new invoice is not a trigger (the schedule's own pass sees it). */
export const recomputeOnDocumentIssued = defineConsumer({
  name: "nrw.recompute_on_document_issued",
  module: "nrw",
  event: documentIssued,
  async handle(ctx, e) {
    if (ctx.replay) return;
    if (!e.relatedDocumentId && !e.replacesDocumentId) return;
    await queueRecompute(ctx.tx, ctx.organizationId, ctx.eventId, e);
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
