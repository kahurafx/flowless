import type { Transaction } from "@flowless/db";
import { sql } from "drizzle-orm";
import { readSetting } from "../../kernel/config-store";
import { defineConsumer } from "../../kernel/events";
import { raiseException } from "../../kernel/exception-store";
import { regionalSetting } from "../../kernel/regional";
import { readingById, readingRecorded, readingStatusChanged } from "../metering";
import { exceptionKey } from "./corrections";
import { monthEnd, monthStart } from "./mapping";
import { periodOfInstant } from "./run-input";
import { todayIn } from "@flowless/shared-types";

/*
 * B-14, M-11: Metering tells Billing about a reading that changes what a past period should
 * have cost. Billing raises a visible "correction needed" exception (owner: the team queue,
 * age from the raise time, one per account and period) that `corrections.post` resolves. It
 * never posts a correction by itself: who may do that depends on the grace window and the
 * evidence (`correction-policy.ts`).
 *
 * Only customer meters count: a bulk or master meter (M-12) is never billed.
 *
 * Triggers: a routine reading recorded with the CLOSED_PERIOD flag (a late reading), a
 * correction of a reading (it supersedes the old one) whose period was billed, and a billed
 * reading voided.
 */

/** Was the period billed (a live invoice that ends in it)? */
export async function periodBilled(tx: Transaction, accountId: string, period: string): Promise<boolean> {
  const rows = await tx.execute<{ n: string }>(sql`
    select count(*)::text as n from billing.document d
     where d.account_id = ${accountId} and d.kind = 'invoice'
       and d.period_to between ${monthStart(period)} and ${monthEnd(period)}
       and not exists (select 1 from billing.document r where r.reverses_document_id = d.id)`);
  return Number(rows[0]?.n ?? 0) > 0;
}

/** Metering's port (Phase 9 P4): was the period this reading falls in billed, and under which bill number? */
export async function readingBillingFacts(tx: Transaction, f: { accountId: string; readAt: Date }) {
  const period = periodOfInstant(f.readAt, (await readSetting(tx, regionalSetting)).value.timeZone);
  const rows = await tx.execute<{ number: string }>(sql`
    select d.number from billing.document d
     where d.account_id = ${f.accountId} and d.kind = 'invoice'
       and d.period_to between ${monthStart(period)} and ${monthEnd(period)}
       and not exists (select 1 from billing.document r where r.reverses_document_id = d.id)
     order by d.created_at limit 1`);
  return { billed: rows.length > 0, invoiceNumber: rows[0]?.number ?? null };
}

/** M-12: nothing is billed on a bulk or master meter. Asked of Metering, not the payload, so events published earlier are covered. */
const isBilledMeter = async (tx: Transaction, readingId: string) => (await readingById(tx, readingId))?.meterKind === "customer";

async function raiseNeeded(tx: Transaction, organizationId: string, accountId: string, period: string, why: string) {
  await raiseException(tx, organizationId, {
    type: "CORRECTION_NEEDED",
    source: "billing",
    title: `Correction needed for ${period}`,
    detail: `${why}. Preview it with billing.corrections.preview and post it with corrections.post.`,
    subject: { kind: "account", ref: accountId },
    dedupeKey: exceptionKey(accountId, period),
  });
}

export const correctionNeededOnRecorded = defineConsumer({
  name: "billing.correction_needed_on_reading",
  module: "billing",
  event: readingRecorded,
  async handle(ctx, e) {
    // A customer reading that agrees with the meter reader's is only a witness: it is never billed, so it corrects nothing.
    if (ctx.replay || !e.accountId || e.purpose !== "routine" || e.source === "estimate" || e.flags.includes("AGREES_WITH_STAFF")) return;
    // A customer reading waiting for review changes no bill: if it is accepted later, the status consumer below asks.
    if (e.source === "customer" && !e.cleared) return;
    const timeZone = (await readSetting(ctx.tx, regionalSetting)).value.timeZone;
    const period = periodOfInstant(new Date(e.readAt), timeZone);
    const late = e.flags.includes("CLOSED_PERIOD");
    if ((!late && !e.replacesReadingId) || !(await isBilledMeter(ctx.tx, e.readingId))) return;
    if (late) {
      await raiseNeeded(ctx.tx, ctx.organizationId, e.accountId, period, `A reading dated ${todayIn(timeZone, new Date(e.readAt))} arrived for a closed period`);
    } else if (e.replacesReadingId && (await periodBilled(ctx.tx, e.accountId, period))) {
      await raiseNeeded(ctx.tx, ctx.organizationId, e.accountId, period, `A reading of ${period} that was already billed was corrected`);
    }
  },
});

export const correctionNeededOnStatus = defineConsumer({
  name: "billing.correction_needed_on_void",
  module: "billing",
  event: readingStatusChanged,
  async handle(ctx, e) {
    if (ctx.replay || !e.accountId) return;
    const accepted = e.status === "valid" && e.cleared;
    if (e.status !== "voided" && !accepted) return;
    const reading = await readingById(ctx.tx, e.readingId);
    if (!reading || reading.meterKind !== "customer" || reading.purpose !== "routine" || reading.kind === "estimate") return;
    // A customer's late reading (read inside a closed period) that a reviewer cleared now changes what the period should have cost.
    if (accepted && !(reading.source === "customer" && reading.flags.includes("CLOSED_PERIOD"))) return;
    const period = periodOfInstant(reading.readAt, (await readSetting(ctx.tx, regionalSetting)).value.timeZone);
    if (accepted || (await periodBilled(ctx.tx, e.accountId, period))) {
      await raiseNeeded(ctx.tx, ctx.organizationId, e.accountId, period, e.status === "voided" ? `A reading of ${period} that was already billed was voided` : `A late customer reading of ${period} was accepted`);
    }
  },
});
