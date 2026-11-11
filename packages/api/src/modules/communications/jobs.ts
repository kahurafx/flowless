import { withTenant, type Database } from "@flowless/db";
import { message, smsCallbackInbox } from "@flowless/db/schema/communications";
import { and, asc, eq, lte, or, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { systemEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { defineJob, enqueueJob } from "../../kernel/jobs";
import { loadCredentials } from "./credentials";
import { applyReceipt, deliverOne, pollOne } from "./deliver";
import { adapterFor } from "./providers";
import { deliverySetting } from "./settings";
import { handleInboundSms } from "./worklists";

/*
 * The worker half of Communications (NF-12, NF-24). `communications.deliver` with a message id
 * sends that one message now (queued by the consumer); without one it is the sweep: it sends
 * every due queued message (retries and holds) and asks about, or gives up on, submitted
 * messages with no delivery report. Each message is handled in its own transaction; one that
 * cannot be handled becomes a visible exception with its age, resolved by the next success.
 * `communications.process_receipt` reads a stored delivery-report callback.
 */

export const sweepFailureKey = (messageId: string) => `communications.sweep:${messageId}`;

export interface DeliverySummary {
  sent: number;
  retrying: number;
  failed: number;
  held: number;
  polled: number;
  errors: number;
}

export const deliverJob = defineJob({
  type: "communications.deliver",
  module: "communications",
  label: "Message delivery",
  maxAttempts: 3,
  schema: z.object({ messageId: z.uuid().optional() }),
  async run(ctx, { messageId }): Promise<DeliverySummary> {
    const summary: DeliverySummary = { sent: 0, retrying: 0, failed: 0, held: 0, polled: 0, errors: 0 };
    const now = new Date();
    const setting = await ctx.withTenant(async (tx) => (await readSetting(tx, deliverySetting)).value);
    const count = (outcome: string) => {
      if (outcome === "submitted") summary.sent += 1;
      else if (outcome === "retrying") summary.retrying += 1;
      else if (outcome === "failed" || outcome === "opted_out") summary.failed += 1;
      else if (outcome === "held") summary.held += 1;
    };

    if (messageId) {
      count(await ctx.withTenant((tx) => deliverOne(tx, ctx.organizationId, messageId, setting, now)));
      return summary;
    }

    const { due, waiting } = await ctx.withTenant(async (tx) => ({
      due: await tx
        .select({ id: message.id })
        .from(message)
        .where(and(eq(message.status, "queued"), or(isNull(message.nextAttemptAt), lte(message.nextAttemptAt, now))))
        .orderBy(asc(message.createdAt))
        .limit(setting.batch),
      waiting: await tx
        .select({ id: message.id })
        .from(message)
        .where(and(eq(message.status, "submitted"), lte(message.submittedAt, new Date(now.getTime() - setting.pollAfterMinutes * 60_000))))
        .orderBy(asc(message.submittedAt))
        .limit(setting.batch),
    }));

    for (const { id } of due) {
      await ctx.heartbeat();
      try {
        count(
          await ctx.withTenant(async (tx) => {
            const outcome = await deliverOne(tx, ctx.organizationId, id, setting, now);
            await resolveByDedupeKey(tx, sweepFailureKey(id), "Handled successfully");
            return outcome;
          }),
        );
      } catch (error) {
        summary.errors += 1;
        await raiseSweepFailure(ctx, id, "could not be sent", error);
      }
    }
    for (const { id } of waiting) {
      await ctx.heartbeat();
      try {
        const outcome = await ctx.withTenant(async (tx) => {
          const result = await pollOne(tx, ctx.organizationId, id, setting, now);
          await resolveByDedupeKey(tx, sweepFailureKey(id), "Checked successfully");
          return result;
        });
        if (outcome !== "skipped") summary.polled += 1;
        if (outcome === "gave_up" || outcome === "failed") summary.failed += 1;
      } catch (error) {
        summary.errors += 1;
        await raiseSweepFailure(ctx, id, "could not be checked at the provider", error);
      }
    }
    return summary;
  },
});

async function raiseSweepFailure(ctx: { organizationId: string; withTenant: <R>(fn: (tx: import("@flowless/db").Transaction) => Promise<R>) => Promise<R> }, messageId: string, what: string, error: unknown) {
  // The message's own transaction rolled back; the exception goes in a new one (NF-24).
  await ctx.withTenant((tx) =>
    raiseException(tx, ctx.organizationId, {
      type: "UNDELIVERED_MESSAGE",
      source: "communications",
      title: `A message ${what}`,
      detail: error instanceof Error ? error.message.slice(0, 500) : "Unknown error",
      subject: { kind: "message", ref: messageId },
      dedupeKey: sweepFailureKey(messageId),
    }),
  );
}

/** Reads one stored delivery report. Throws when its message is not found yet, so the runner retries with backoff and, at the end, raises a JOB_FAILURE exception. */
export const processReceiptJob = defineJob({
  type: "communications.process_receipt",
  module: "communications",
  label: "SMS delivery report",
  maxAttempts: 6,
  schema: z.object({ inboxId: z.uuid() }),
  async run(ctx, { inboxId }) {
    return ctx.withTenant(async (tx) => {
      const [inbox] = await tx.select().from(smsCallbackInbox).where(eq(smsCallbackInbox.id, inboxId));
      if (!inbox) throw new Error(`Delivery report ${inboxId} is not in the inbox`);
      const adapter = adapterFor(inbox.provider);
      const loaded = await loadCredentials(tx, ctx.organizationId, inbox.provider);
      if (!adapter || !loaded) throw new Error(`No ${inbox.provider} credentials to read delivery report ${inboxId} with`);
      if (inbox.kind === "inbound") {
        if (!adapter.parseInbound) throw new Error(`${inbox.provider} does not read inbound messages`);
        const outcomes: string[] = [];
        for (const m of adapter.parseInbound(loaded.credentials, { kind: inbox.kind, rawBody: inbox.rawBody, headers: {}, now: inbox.receivedAt })) {
          outcomes.push(await handleInboundSms(systemEnv(tx, ctx.organizationId), { from: m.from, text: m.text }));
        }
        return { outcomes };
      }
      const receipts = adapter.parseReceipts(loaded.credentials, { kind: inbox.kind, rawBody: inbox.rawBody, headers: {}, now: inbox.receivedAt });
      const outcomes: string[] = [];
      for (const r of receipts) {
        outcomes.push(await applyReceipt(tx, ctx.organizationId, { provider: inbox.provider, providerReference: r.providerReference, outcome: r.outcome, detail: r.detail, dedupeKey: r.dedupeKey, payload: r.raw }));
      }
      return { outcomes };
    });
  },
});

const WINDOW_MS = 60_000;

/**
 * The worker's sweep: for every organization licensed for Communications with a message to
 * send or follow, queues one `communications.deliver` sweep job (idempotent per minute).
 * Returns how many jobs were newly queued.
 */
export async function sweepMessageDelivery(db: Database, { batch = 50, now = new Date() }: { batch?: number; now?: Date } = {}): Promise<number> {
  let queued = 0;
  let after: string | null = null;
  const bucket = Math.floor(now.getTime() / WINDOW_MS);
  for (;;) {
    const orgs: { organization_id: string }[] = await db.execute(sql`select * from communications.delivery_organizations(${after}::uuid, ${batch})`);
    for (const { organization_id: organizationId } of orgs) {
      await withTenant(db, organizationId, async (tx) => {
        const key = `communications.deliver:${organizationId}:${bucket}`;
        const before = await tx.execute<{ n: number }>(sql`select count(*)::int as n from kernel.job where type = ${deliverJob.type} and idempotency_key = ${key}`);
        await enqueueJob(tx, organizationId, deliverJob, {}, { idempotencyKey: key });
        if ((before[0]?.n ?? 0) === 0) queued += 1;
      });
    }
    if (orgs.length < batch) break;
    after = orgs[orgs.length - 1]!.organization_id;
  }
  return queued;
}
