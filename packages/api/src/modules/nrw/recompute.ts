import type { Transaction } from "@flowless/db";
import { balanceRun } from "@flowless/db/schema/nrw";
import { and, gte, lte } from "drizzle-orm";
import { defineConsumer } from "../../kernel/events";
import { enqueueJob } from "../../kernel/jobs";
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

/** Windows with a computed run that overlap the dates, one pair per distinct window. */
export async function computedWindowsOverlapping(tx: Transaction, from: string, to: string): Promise<{ from: string; to: string }[]> {
  return tx
    .selectDistinct({ from: balanceRun.windowFrom, to: balanceRun.windowTo })
    .from(balanceRun)
    .where(and(lte(balanceRun.windowFrom, to), gte(balanceRun.windowTo, from)));
}

async function queueRecompute(tx: Transaction, organizationId: string, eventId: string, span: { periodFrom: string | null; periodTo: string | null }) {
  if (!span.periodFrom || !span.periodTo) return;
  for (const w of await computedWindowsOverlapping(tx, span.periodFrom, span.periodTo)) {
    await enqueueJob(tx, organizationId, computeJob, { day: w.to, compute: false, window: w }, { idempotencyKey: `nrw.recompute:${eventId}:${w.from}:${w.to}` });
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
