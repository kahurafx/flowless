import { withTenant, type Database, type Transaction } from "@flowless/db";
import { paymentEvent, paymentTransition, PAYMENT_PROVIDERS, type PaymentProvider } from "@flowless/db/schema/payments";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { systemEnv } from "../../kernel/action-env";
import { defineSetting, readSetting } from "../../kernel/config-store";
import { enqueueJob, defineJob } from "../../kernel/jobs";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { loadCredentials } from "./credentials";
import { ingestPayment } from "./ingest";
import { adapterFor, getHttp } from "./providers";
import { latestTransition, lockPayment, moveTo, eventById } from "./store";

/*
 * Provider status polling (P-07), the backstop for a dropped callback. A payment stuck
 * `initiated` or `pending` longer than `minAgeMinutes` is asked about at its provider through the
 * adapter's `queryStatus`: succeeded goes through `ingestPayment` exactly as the callback would
 * (so it posts once, and the callback arriving later is a repeat and a no-op), failed moves it to
 * `failed`, still pending waits, and one that is still pending after `giveUpAfterHours` is failed
 * with that reason. The worker's sweep queues one `payments.poll_provider` job per organization and
 * enabled provider (idempotent per five minute window); every payment is handled in its own
 * transaction, and a payment that cannot be checked becomes a JOB_FAILURE exception (key
 * `payments.poll:<eventId>`) with an age, resolved by the next successful check.
 */

export const pollingSettingSchema = z.object({
  enabled: z.boolean().default(true),
  /** How long a push may wait for its callback before we ask the provider. */
  minAgeMinutes: z.number().int().min(1).max(1440).default(5),
  /** A push still pending after this long is failed. */
  giveUpAfterHours: z.number().int().min(1).max(720).default(48),
  /** Payments checked per provider per run. */
  batch: z.number().int().min(1).max(200).default(50),
});
export type PollingSetting = z.infer<typeof pollingSettingSchema>;

export const pollingSetting = defineSetting<PollingSetting>({
  key: "payments.polling",
  module: "payments",
  label: "Provider status polling",
  description: "Whether and when stuck pending payments are checked at the provider.",
  schema: pollingSettingSchema,
  default: pollingSettingSchema.parse({}),
});

export const pollFailureKey = (eventId: string) => `payments.poll:${eventId}`;

export type PollOutcome = "pending" | "received" | "failed" | "gave_up" | "skipped";

async function pollOne(tx: Transaction, organizationId: string, provider: PaymentProvider, eventId: string, setting: PollingSetting, now: Date): Promise<PollOutcome> {
  const env = systemEnv(tx, organizationId);
  await lockPayment(tx, eventId);
  const event = await eventById(tx, eventId);
  const last = event ? await latestTransition(tx, eventId) : undefined;
  if (!event || (last?.toState !== "initiated" && last?.toState !== "pending")) return "skipped";
  const adapter = adapterFor(provider);
  const loaded = await loadCredentials(tx, organizationId, provider);
  if (!adapter?.queryStatus || !loaded || !loaded.enabled) return "skipped";

  const status = await adapter.queryStatus(getHttp(), loaded.credentials, event.providerReference, now);
  if (status.state === "pending") {
    if (now.getTime() - event.recordedAt.getTime() >= setting.giveUpAfterHours * 3_600_000) {
      await moveTo(env, event, "failed", { reason: `No result from ${adapter.label} after ${setting.giveUpAfterHours} hours`, detail: { via: "polling", gaveUp: true } });
      return "gave_up";
    }
    return "pending";
  }
  if (status.state === "failed") {
    await moveTo(env, event, "failed", { reason: status.reason, detail: { via: "polling", ...status.detail } });
    return "failed";
  }
  // Succeeded: exactly what the callback would have done. The amount is the one we initiated.
  await ingestPayment(env, {
    channel: event.channel,
    providerReference: event.providerReference,
    amount: event.amount,
    currency: event.currency,
    accountReference: event.accountReference,
    payerPhone: event.payerPhone,
    payerName: event.payerName,
    applicationId: event.applicationId,
    payload: { polled: status.detail, reason: status.reason },
    occurredAt: event.occurredAt,
    state: "received",
    via: "polling",
  });
  return "received";
}

export interface PollSummary {
  checked: number;
  received: number;
  failed: number;
  gaveUp: number;
  stillPending: number;
  errors: number;
}

export const pollProviderJob = defineJob({
  type: "payments.poll_provider",
  module: "payments",
  label: "Payment status polling",
  maxAttempts: 3,
  schema: z.object({ provider: z.enum(PAYMENT_PROVIDERS) }),
  async run(ctx, { provider }): Promise<PollSummary> {
    const adapter = adapterFor(provider);
    const summary: PollSummary = { checked: 0, received: 0, failed: 0, gaveUp: 0, stillPending: 0, errors: 0 };
    if (!adapter?.queryStatus) return summary;
    const now = new Date();
    const { setting, candidates } = await ctx.withTenant(async (tx) => {
      const setting = (await readSetting(tx, pollingSetting)).value;
      if (!setting.enabled) return { setting, candidates: [] as { id: string; reference: string }[] };
      const rows = await tx
        .select({ id: paymentEvent.id, reference: paymentEvent.providerReference })
        .from(paymentEvent)
        .innerJoin(
          paymentTransition,
          and(
            eq(paymentTransition.organizationId, paymentEvent.organizationId),
            eq(paymentTransition.paymentEventId, paymentEvent.id),
            sql`${paymentTransition.step} = (select max(m.step) from payments.payment_transition m where m.organization_id = ${paymentEvent.organizationId} and m.payment_event_id = ${paymentEvent.id})`,
          ),
        )
        .where(
          and(
            inArray(paymentTransition.toState, ["initiated", "pending"]),
            inArray(paymentEvent.channel, [...adapter.channels]),
            lte(paymentEvent.recordedAt, new Date(now.getTime() - setting.minAgeMinutes * 60_000)),
          ),
        )
        .orderBy(asc(paymentEvent.recordedAt))
        .limit(setting.batch);
      return { setting, candidates: rows };
    });

    for (const candidate of candidates) {
      await ctx.heartbeat();
      try {
        const outcome = await ctx.withTenant(async (tx) => {
          const result = await pollOne(tx, ctx.organizationId, provider, candidate.id, setting, now);
          await resolveByDedupeKey(tx, pollFailureKey(candidate.id), "Checked successfully");
          return result;
        });
        summary.checked += outcome === "skipped" ? 0 : 1;
        if (outcome === "received") summary.received += 1;
        else if (outcome === "failed") summary.failed += 1;
        else if (outcome === "gave_up") summary.gaveUp += 1;
        else if (outcome === "pending") summary.stillPending += 1;
      } catch (error) {
        summary.errors += 1;
        // The payment's own transaction rolled back; the exception goes in a new one.
        await ctx.withTenant((tx) =>
          raiseException(tx, ctx.organizationId, {
            type: "JOB_FAILURE",
            source: "payments",
            title: `Payment ${candidate.reference} could not be checked at ${adapter.label}`,
            detail: error instanceof Error ? error.message.slice(0, 500) : "Unknown error",
            subject: { kind: "payment", ref: candidate.reference },
            dedupeKey: pollFailureKey(candidate.id),
          }),
        );
      }
    }
    return summary;
  },
});

const WINDOW_MS = 5 * 60_000;

/**
 * The worker's polling sweep: for every organization licensed for Payments with a push waiting,
 * queues one poll job per enabled provider that can be asked (idempotent per five minute window).
 * Returns how many jobs were newly queued.
 */
export async function sweepProviderPolling(db: Database, { batch = 50, now = new Date() }: { batch?: number; now?: Date } = {}): Promise<number> {
  let queued = 0;
  let after: string | null = null;
  const bucket = Math.floor(now.getTime() / WINDOW_MS);
  for (;;) {
    const orgs: { organization_id: string }[] = await db.execute(sql`select * from payments.polling_organizations(${after}::uuid, ${batch})`);
    for (const { organization_id: organizationId } of orgs) {
      await withTenant(db, organizationId, async (tx) => {
        if (!(await readSetting(tx, pollingSetting)).value.enabled) return;
        for (const provider of PAYMENT_PROVIDERS) {
          if (!adapterFor(provider)?.queryStatus) continue;
          const loaded = await loadCredentials(tx, organizationId, provider);
          if (!loaded?.enabled) continue;
          const key = `payments.poll:${organizationId}:${provider}:${bucket}`;
          const before = await tx.execute<{ n: number }>(sql`select count(*)::int as n from kernel.job where type = ${pollProviderJob.type} and idempotency_key = ${key}`);
          await enqueueJob(tx, organizationId, pollProviderJob, { provider }, { idempotencyKey: key });
          if ((before[0]?.n ?? 0) === 0) queued += 1;
        }
      });
    }
    if (orgs.length < batch) return queued;
    after = orgs[orgs.length - 1]!.organization_id;
  }
}
