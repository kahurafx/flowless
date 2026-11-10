import { outboxEvent, recordAudit, webhookAttempt, webhookDelivery, webhookEndpoint, withTenant, type Database, type Transaction } from "@flowless/db";
import type { ModuleKey } from "@flowless/shared-types";
import { and, count, desc, eq, gt, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { defineSetting, readSetting } from "./config-store";
import { defineConsumer, type Consumer, type EventDef } from "./events";
import { raiseException, resolveByDedupeKey } from "./exception-store";
import { postWebhook, BlockedError } from "./ssrf";
import { decryptSecret, signWebhook } from "./webhook-crypto";

/*
 * Signed webhooks (K-11), delivered from the outbox. A module publishes an event as usual; the
 * composition root marks it public (`kernel.publicEvent`), which adds a fan-out consumer here.
 * The consumer only writes `webhook_delivery` rows (one per subscribed, active endpoint) in the
 * event's transaction. `deliverDueWebhooks` (the worker) sends them, signs each attempt, logs it
 * in `webhook_attempt`, backs off exponentially, and after the configured number of attempts
 * marks the delivery failed and raises a WEBHOOK_FAILURE exception owned by the endpoint's
 * creator (NF-24). After enough consecutive failed deliveries the endpoint is paused.
 */

export const webhookSetting = defineSetting({
  key: "kernel.webhooks",
  module: "kernel",
  label: "Webhook delivery",
  description: "How often a failing webhook is retried before it becomes an exception, and when an endpoint is paused.",
  schema: z.object({
    maxAttempts: z.number().int().min(1).max(30).default(8),
    baseDelaySeconds: z.number().int().min(1).max(3600).default(30),
    maxDelaySeconds: z.number().int().min(1).max(86_400).default(21_600),
    /** Pause an endpoint after this many failed deliveries in a row; 0 never pauses. */
    pauseAfterFailedDeliveries: z.number().int().min(0).max(1000).default(5),
    timeoutSeconds: z.number().int().min(1).max(30).default(10),
  }),
  default: { maxAttempts: 8, baseDelaySeconds: 30, maxDelaySeconds: 21_600, pauseAfterFailedDeliveries: 5, timeoutSeconds: 10 },
});

/** Seconds to wait after the `attempt`th failed try (1-based): base, 2x, 4x … capped. */
export const webhookBackoffSeconds = (attempt: number, base: number, max: number) => Math.min(base * 2 ** (attempt - 1), max);

export interface PublicEvent {
  type: string;
  module: ModuleKey | "kernel";
  label: string;
}

const catalogue: PublicEvent[] = [];
/** The events organizations may subscribe to. Live: filled by wiring. */
export const publicEvents: readonly PublicEvent[] = catalogue;

export interface WebhookEnvelope {
  id: string | null;
  type: string;
  version: number;
  organizationId: string;
  createdAt: string;
  data: unknown;
}

/** Marks an event public and returns the consumer that fans it out to endpoints. */
export function registerPublicEvent<T>(event: EventDef<T>, module: ModuleKey | "kernel", label = event.type): Consumer<T> {
  if (catalogue.some((e) => e.type === event.type)) throw new Error(`Public event "${event.type}" is registered twice`);
  catalogue.push({ type: event.type, module, label });
  return defineConsumer({
    name: `kernel.webhooks.fan_out:${event.type}`,
    module,
    event,
    async handle(ctx, payload) {
      if (ctx.replay) return; // a replay rebuilds state; it must not call outside systems again
      const [row] = await ctx.tx.select({ occurredAt: outboxEvent.occurredAt, version: outboxEvent.version }).from(outboxEvent).where(eq(outboxEvent.id, ctx.eventId));
      const endpoints = await ctx.tx
        .select({ id: webhookEndpoint.id })
        .from(webhookEndpoint)
        .where(and(eq(webhookEndpoint.status, "active"), sql`${webhookEndpoint.eventTypes} ? ${event.type}::text`));
      const envelope: WebhookEnvelope = {
        id: ctx.eventId,
        type: event.type,
        version: row?.version ?? event.version,
        organizationId: ctx.organizationId,
        createdAt: (row?.occurredAt ?? new Date()).toISOString(),
        data: payload,
      };
      for (const e of endpoints) {
        await ctx.tx
          .insert(webhookDelivery)
          .values({ organizationId: ctx.organizationId, endpointId: e.id, eventId: ctx.eventId, eventType: event.type, payload: envelope })
          .onConflictDoNothing();
      }
    },
  });
}

/** A synthetic ping for "send a test"; there is no outbox event behind it. */
export function testEnvelope(organizationId: string): WebhookEnvelope {
  return { id: null, type: "webhook.test", version: 1, organizationId, createdAt: new Date().toISOString(), data: { message: "This is a test delivery from Flowless." } };
}

export interface DeliverOptions {
  batch?: number;
  leaseSeconds?: number;
  /** Test hook; defaults to the SSRF-guarded sender. */
  send?: typeof postWebhook;
  allowPrivate?: boolean;
  now?: () => Date;
}

export interface DeliverResult {
  claimed: number;
  delivered: number;
  retrying: number;
  failed: number;
}

type Prepared =
  | { skip: true }
  | { skip: false; url: string; secret: string; body: string; eventId: string | null; eventType: string; attemptNo: number; timeoutMs: number; endpointId: string };

async function prepare(tx: Transaction, deliveryId: string): Promise<Prepared> {
  const [d] = await tx.select().from(webhookDelivery).where(and(eq(webhookDelivery.id, deliveryId), eq(webhookDelivery.status, "pending")));
  if (!d) return { skip: true };
  const [e] = await tx.select().from(webhookEndpoint).where(eq(webhookEndpoint.id, d.endpointId));
  if (!e || e.status !== "active") {
    // Paused endpoints keep their pending deliveries; look again later.
    await tx.update(webhookDelivery).set({ nextAttemptAt: new Date(Date.now() + 300_000) }).where(eq(webhookDelivery.id, d.id));
    return { skip: true };
  }
  const settings = (await readSetting(tx, webhookSetting)).value;
  return {
    skip: false,
    url: e.url,
    secret: decryptSecret(e.secretCiphertext),
    body: JSON.stringify(d.payload),
    eventId: d.eventId,
    eventType: d.eventType,
    attemptNo: d.attempts + 1,
    timeoutMs: settings.timeoutSeconds * 1000,
    endpointId: e.id,
  };
}

async function record(
  tx: Transaction,
  organizationId: string,
  deliveryId: string,
  p: Extract<Prepared, { skip: false }>,
  outcome: { kind: "ok" | "http_error" | "network_error" | "blocked"; statusCode: number | null; error: string | null; durationMs: number },
  at: Date,
): Promise<"delivered" | "retrying" | "failed"> {
  const settings = (await readSetting(tx, webhookSetting)).value;
  await tx.insert(webhookAttempt).values({
    organizationId,
    deliveryId,
    attemptNo: p.attemptNo,
    attemptedAt: at,
    durationMs: outcome.durationMs,
    outcome: outcome.kind,
    statusCode: outcome.statusCode,
    error: outcome.error,
  });
  const common = { attempts: p.attemptNo, lastStatusCode: outcome.statusCode, lastError: outcome.error };
  const key = `webhook:${p.endpointId}`;

  if (outcome.kind === "ok") {
    await tx.update(webhookDelivery).set({ ...common, status: "delivered", completedAt: at }).where(eq(webhookDelivery.id, deliveryId));
    await resolveByDedupeKey(tx, key, "A delivery succeeded");
    return "delivered";
  }
  // A blocked address never gets better by waiting.
  if (outcome.kind !== "blocked" && p.attemptNo < settings.maxAttempts) {
    const delay = webhookBackoffSeconds(p.attemptNo, settings.baseDelaySeconds, settings.maxDelaySeconds);
    await tx.update(webhookDelivery).set({ ...common, nextAttemptAt: new Date(at.getTime() + delay * 1000) }).where(eq(webhookDelivery.id, deliveryId));
    return "retrying";
  }
  await tx.update(webhookDelivery).set({ ...common, status: "failed", completedAt: at }).where(eq(webhookDelivery.id, deliveryId));

  const [endpoint] = await tx.select().from(webhookEndpoint).where(eq(webhookEndpoint.id, p.endpointId));
  let paused = false;
  if (endpoint && endpoint.status === "active" && settings.pauseAfterFailedDeliveries > 0) {
    const [lastOk] = await tx
      .select({ at: webhookDelivery.completedAt })
      .from(webhookDelivery)
      .where(and(eq(webhookDelivery.endpointId, p.endpointId), eq(webhookDelivery.status, "delivered"), isNotNull(webhookDelivery.completedAt)))
      .orderBy(desc(webhookDelivery.completedAt))
      .limit(1);
    const [row] = await tx
      .select({ n: count() })
      .from(webhookDelivery)
      .where(and(eq(webhookDelivery.endpointId, p.endpointId), eq(webhookDelivery.status, "failed"), lastOk?.at ? gt(webhookDelivery.completedAt, lastOk.at) : undefined));
    if ((row?.n ?? 0) >= settings.pauseAfterFailedDeliveries) {
      const reason = `Paused automatically after ${row!.n} failed deliveries in a row`;
      await tx.update(webhookEndpoint).set({ status: "paused", pausedReason: reason, updatedAt: at }).where(eq(webhookEndpoint.id, p.endpointId));
      await recordAudit(tx, {
        organizationId,
        source: "system",
        actorUserId: null,
        actorLabel: "System",
        action: "integrations.webhook_pause",
        subjectType: "webhook_endpoint",
        subjectId: p.endpointId,
        before: { status: "active" },
        after: { status: "paused", reason },
      });
      paused = true;
    }
  }
  await raiseException(tx, organizationId, {
    type: "WEBHOOK_FAILURE",
    source: "kernel",
    title: paused ? "Webhook endpoint paused after repeated failures" : "Webhook delivery failed",
    detail: `${endpoint?.url ?? "Endpoint"}: ${p.eventType} was not delivered after ${p.attemptNo} attempt${p.attemptNo === 1 ? "" : "s"}. ${outcome.error ?? ""}${paused ? " The endpoint was paused." : ""}`.trim(),
    subject: { kind: "webhook", ref: p.endpointId },
    ownerUserId: endpoint?.createdByUserId ?? null,
    dedupeKey: key,
  });
  return "failed";
}

/** Sends the webhook deliveries that are due, across tenants. Called in a loop by the worker. */
export async function deliverDueWebhooks(db: Database, options: DeliverOptions = {}): Promise<DeliverResult> {
  const { batch = 20, leaseSeconds = 60, send = postWebhook, now = () => new Date() } = options;
  const claimed = await db.execute<{ id: string; organization_id: string }>(sql`select * from kernel.claim_webhook_deliveries(${batch}, ${leaseSeconds})`);
  const result: DeliverResult = { claimed: claimed.length, delivered: 0, retrying: 0, failed: 0 };
  for (const row of claimed) {
    const orgId = row.organization_id;
    const p = await withTenant(db, orgId, (tx) => prepare(tx, row.id));
    if (p.skip) continue;
    const started = Date.now();
    const timestamp = Math.floor(started / 1000);
    let outcome: Parameters<typeof record>[4];
    try {
      const res = await send(
        p.url,
        {
          "Content-Type": "application/json",
          "User-Agent": "Flowless-Webhooks/1",
          "Flowless-Signature": signWebhook(p.secret, p.body, timestamp),
          "Flowless-Event-Type": p.eventType,
          "Flowless-Event-Id": p.eventId ?? "",
          "Flowless-Delivery-Id": row.id,
          "Flowless-Attempt": String(p.attemptNo),
        },
        p.body,
        { timeoutMs: p.timeoutMs, ...(options.allowPrivate === undefined ? {} : { allowPrivate: options.allowPrivate }) },
      );
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      outcome = { kind: ok ? "ok" : "http_error", statusCode: res.statusCode, error: ok ? null : `Endpoint answered ${res.statusCode}`, durationMs: Date.now() - started };
    } catch (error) {
      outcome = {
        kind: error instanceof BlockedError ? "blocked" : "network_error",
        statusCode: null,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        durationMs: Date.now() - started,
      };
    }
    const state = await withTenant(db, orgId, (tx) => record(tx, orgId, row.id, p, outcome, now()));
    result[state] += 1;
  }
  return result;
}
