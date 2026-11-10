import { apiKey, type Transaction, webhookAttempt, webhookDelivery, webhookEndpoint } from "@flowless/db";
import { isPermission, PERMISSIONS, type Permission } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, lt } from "drizzle-orm";
import { z } from "zod";
import { permittedProcedure, router, type AuditNote } from "../trpc";
import { KEY_FORBIDDEN_PERMISSIONS, newApiToken } from "./api-keys";
import { loadEntitlements } from "./entitlement-store";
import { webhookUrlProblem } from "./ssrf";
import { encryptSecret, newWebhookSecret } from "./webhook-crypto";
import { publicEvents, testEnvelope } from "./webhooks";

/*
 * Managing the public API and webhooks (K-11), all behind `integrations:manage` and audited
 * (K-06). Secrets (a key's token, a webhook's signing secret) are returned once, on creation
 * or rotation, and never again; audit entries never contain them.
 */

const p = permittedProcedure("integrations:manage");
const idInput = z.object({ id: z.uuid() });

const keyPermission = z
  .string()
  .refine(isPermission, "Unknown permission")
  .refine((v) => !(KEY_FORBIDDEN_PERMISSIONS as readonly string[]).includes(v), "A key cannot manage access, settings or integrations");

const eventTypes = z.array(z.string().min(1).max(100)).min(1).max(50);

const keyView = (k: typeof apiKey.$inferSelect, now = Date.now()) => ({
  id: k.id,
  name: k.name,
  prefix: k.prefix,
  permissions: k.permissions,
  rateLimitPerMinute: k.rateLimitPerMinute,
  createdByUserId: k.createdByUserId,
  createdAt: k.createdAt,
  expiresAt: k.expiresAt,
  lastUsedAt: k.lastUsedAt,
  revokedAt: k.revokedAt,
  status: k.revokedAt ? ("revoked" as const) : k.expiresAt && k.expiresAt.getTime() <= now ? ("expired" as const) : ("active" as const),
});

const endpointView = (e: typeof webhookEndpoint.$inferSelect) => ({
  id: e.id,
  url: e.url,
  description: e.description,
  eventTypes: e.eventTypes,
  status: e.status,
  pausedReason: e.pausedReason,
  createdByUserId: e.createdByUserId,
  createdAt: e.createdAt,
  updatedAt: e.updatedAt,
});

async function endpointOrThrow(tx: Transaction, id: string) {
  const [e] = await tx.select().from(webhookEndpoint).where(eq(webhookEndpoint.id, id));
  if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "Webhook endpoint not found" });
  return e;
}

/** Event types that are public and whose module is licensed. */
async function subscribable(tx: Transaction) {
  const licensed = await loadEntitlements(tx);
  return publicEvents.filter((e) => e.module === "kernel" || licensed.includes(e.module));
}

async function checkEvents(tx: Transaction, types: string[]) {
  const allowed = new Set((await subscribable(tx)).map((e) => e.type));
  const unknown = types.filter((t) => !allowed.has(t));
  if (unknown.length) throw new TRPCError({ code: "BAD_REQUEST", message: `Not available to subscribe to: ${unknown.join(", ")}` });
}

function checkUrl(url: string) {
  const problem = webhookUrlProblem(url);
  if (problem) throw new TRPCError({ code: "BAD_REQUEST", message: problem });
}

export const integrationsRouter = router({
  apiKeys: router({
    list: p.query(async ({ ctx }) => (await ctx.tx.select().from(apiKey).orderBy(desc(apiKey.createdAt))).map((k) => keyView(k))),

    /** Creates a key. The token is in the answer once. Permissions must be ones the caller holds. */
    create: p
      .input(
        z.object({
          name: z.string().trim().min(1).max(100),
          permissions: z.array(keyPermission).min(1).max(PERMISSIONS.length),
          expiresAt: z.date().optional(),
          rateLimitPerMinute: z.number().int().min(1).max(10_000).default(60),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const permissions = [...new Set(input.permissions)] as Permission[];
        const missing = permissions.filter((x) => !ctx.permissions.has(x));
        if (missing.length) throw new TRPCError({ code: "FORBIDDEN", message: `You can only give a key permissions you hold: ${missing.join(", ")}` });
        if (input.expiresAt && input.expiresAt.getTime() <= Date.now()) throw new TRPCError({ code: "BAD_REQUEST", message: "Expiry must be in the future" });
        const { token, prefix, secretHash } = newApiToken();
        const [row] = await ctx.tx
          .insert(apiKey)
          .values({
            organizationId: ctx.organizationId,
            name: input.name,
            prefix,
            secretHash,
            permissions,
            rateLimitPerMinute: input.rateLimitPerMinute,
            createdByUserId: ctx.session.user.id,
            expiresAt: input.expiresAt ?? null,
          })
          .returning();
        await ctx.audit({
          action: "integrations.api_key_create",
          subjectType: "api_key",
          subjectId: row!.id,
          after: { name: row!.name, prefix, permissions, expiresAt: row!.expiresAt?.toISOString() ?? null, rateLimitPerMinute: row!.rateLimitPerMinute },
        });
        return { key: keyView(row!), token };
      }),

    /** Takes effect on the key's next request. Revoking twice is a no-op. */
    revoke: p.input(idInput).mutation(async ({ ctx, input }) => {
      const [before] = await ctx.tx.select().from(apiKey).where(eq(apiKey.id, input.id));
      if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "API key not found" });
      if (before.revokedAt) return keyView(before);
      const [row] = await ctx.tx
        .update(apiKey)
        .set({ revokedAt: new Date(), revokedByUserId: ctx.session.user.id })
        .where(eq(apiKey.id, input.id))
        .returning();
      await ctx.audit({ action: "integrations.api_key_revoke", subjectType: "api_key", subjectId: input.id, before: { name: before.name, prefix: before.prefix } });
      return keyView(row!);
    }),
  }),

  webhooks: router({
    /** Events an endpoint may subscribe to: public and from licensed modules. */
    eventTypes: p.query(({ ctx }) => subscribable(ctx.tx)),

    list: p.query(async ({ ctx }) => (await ctx.tx.select().from(webhookEndpoint).orderBy(desc(webhookEndpoint.createdAt))).map(endpointView)),

    /** The signing secret is in the answer once. */
    create: p
      .input(z.object({ url: z.string().trim().max(2000), description: z.string().trim().max(200).default(""), eventTypes }))
      .mutation(async ({ ctx, input }) => {
        checkUrl(input.url);
        const types = [...new Set(input.eventTypes)];
        await checkEvents(ctx.tx, types);
        const secret = newWebhookSecret();
        const [row] = await ctx.tx
          .insert(webhookEndpoint)
          .values({
            organizationId: ctx.organizationId,
            url: input.url,
            description: input.description,
            eventTypes: types,
            secretCiphertext: encryptSecret(secret),
            createdByUserId: ctx.session.user.id,
          })
          .returning();
        await ctx.audit({ action: "integrations.webhook_create", subjectType: "webhook_endpoint", subjectId: row!.id, after: { url: row!.url, eventTypes: types } });
        return { endpoint: endpointView(row!), secret };
      }),

    update: p
      .input(z.object({ id: z.uuid(), url: z.string().trim().max(2000).optional(), description: z.string().trim().max(200).optional(), eventTypes: eventTypes.optional() }))
      .mutation(async ({ ctx, input }) => {
        const before = await endpointOrThrow(ctx.tx, input.id);
        if (input.url !== undefined) checkUrl(input.url);
        const types = input.eventTypes ? [...new Set(input.eventTypes)] : undefined;
        if (types) await checkEvents(ctx.tx, types);
        const next = { url: input.url ?? before.url, description: input.description ?? before.description, eventTypes: types ?? before.eventTypes };
        const same = next.url === before.url && next.description === before.description && JSON.stringify(next.eventTypes) === JSON.stringify(before.eventTypes);
        if (same) return endpointView(before);
        const [row] = await ctx.tx.update(webhookEndpoint).set({ ...next, updatedAt: new Date() }).where(eq(webhookEndpoint.id, input.id)).returning();
        await ctx.audit({
          action: "integrations.webhook_update",
          subjectType: "webhook_endpoint",
          subjectId: input.id,
          before: { url: before.url, description: before.description, eventTypes: before.eventTypes },
          after: next,
        });
        return endpointView(row!);
      }),

    pause: p.input(idInput).mutation(({ ctx, input }) => setStatus(ctx, input.id, "paused", "Paused manually")),
    resume: p.input(idInput).mutation(({ ctx, input }) => setStatus(ctx, input.id, "active", null)),

    /** A new signing secret, shown once; the old one stops working at once. */
    rotateSecret: p.input(idInput).mutation(async ({ ctx, input }) => {
      await endpointOrThrow(ctx.tx, input.id);
      const secret = newWebhookSecret();
      await ctx.tx.update(webhookEndpoint).set({ secretCiphertext: encryptSecret(secret), updatedAt: new Date() }).where(eq(webhookEndpoint.id, input.id));
      await ctx.audit({ action: "integrations.webhook_rotate_secret", subjectType: "webhook_endpoint", subjectId: input.id });
      return { secret };
    }),

    /** Queues a signed `webhook.test` delivery; the worker sends it within seconds. See `deliveries`. */
    test: p.input(idInput).mutation(async ({ ctx, input }) => {
      const e = await endpointOrThrow(ctx.tx, input.id);
      const [d] = await ctx.tx
        .insert(webhookDelivery)
        .values({ organizationId: ctx.organizationId, endpointId: e.id, eventId: null, eventType: "webhook.test", payload: testEnvelope(ctx.organizationId) })
        .returning({ id: webhookDelivery.id });
      await ctx.audit({ action: "integrations.webhook_test", subjectType: "webhook_endpoint", subjectId: e.id, after: { deliveryId: d!.id } });
      return { deliveryId: d!.id };
    }),

    deliveries: router({
      list: p
        .input(
          z.object({
            endpointId: z.uuid().optional(),
            status: z.enum(["pending", "delivered", "failed"]).optional(),
            before: z.date().optional(),
            limit: z.number().int().min(1).max(200).default(50),
          })
          .default({ limit: 50 }),
        )
        .query(({ ctx, input }) =>
          ctx.tx
            .select({
              id: webhookDelivery.id,
              endpointId: webhookDelivery.endpointId,
              eventId: webhookDelivery.eventId,
              eventType: webhookDelivery.eventType,
              status: webhookDelivery.status,
              attempts: webhookDelivery.attempts,
              nextAttemptAt: webhookDelivery.nextAttemptAt,
              lastStatusCode: webhookDelivery.lastStatusCode,
              lastError: webhookDelivery.lastError,
              redeliveryOfId: webhookDelivery.redeliveryOfId,
              createdAt: webhookDelivery.createdAt,
              completedAt: webhookDelivery.completedAt,
            })
            .from(webhookDelivery)
            .where(
              and(
                input.endpointId ? eq(webhookDelivery.endpointId, input.endpointId) : undefined,
                input.status ? eq(webhookDelivery.status, input.status) : undefined,
                input.before ? lt(webhookDelivery.createdAt, input.before) : undefined,
              ),
            )
            .orderBy(desc(webhookDelivery.createdAt), desc(webhookDelivery.id))
            .limit(input.limit),
        ),

      /** One delivery with the payload sent and every attempt. */
      get: p.input(idInput).query(async ({ ctx, input }) => {
        const [d] = await ctx.tx.select().from(webhookDelivery).where(eq(webhookDelivery.id, input.id));
        if (!d) throw new TRPCError({ code: "NOT_FOUND", message: "Delivery not found" });
        const attempts = await ctx.tx.select().from(webhookAttempt).where(eq(webhookAttempt.deliveryId, d.id)).orderBy(asc(webhookAttempt.attemptNo));
        return { ...d, attempts };
      }),

      /** Sends a delivery again as a new delivery (the original and its attempts stay). */
      redeliver: p.input(idInput).mutation(async ({ ctx, input }) => {
        const [d] = await ctx.tx.select().from(webhookDelivery).where(eq(webhookDelivery.id, input.id));
        if (!d) throw new TRPCError({ code: "NOT_FOUND", message: "Delivery not found" });
        if (d.status === "pending") throw new TRPCError({ code: "CONFLICT", message: "That delivery is still being attempted" });
        const [row] = await ctx.tx
          .insert(webhookDelivery)
          .values({ organizationId: ctx.organizationId, endpointId: d.endpointId, eventId: d.eventId, eventType: d.eventType, payload: d.payload, redeliveryOfId: d.id })
          .returning({ id: webhookDelivery.id });
        await ctx.audit({ action: "integrations.webhook_redeliver", subjectType: "webhook_delivery", subjectId: d.id, after: { newDeliveryId: row!.id } });
        return { deliveryId: row!.id };
      }),
    }),
  }),
});

async function setStatus(
  ctx: { tx: Transaction; audit: (n: AuditNote) => Promise<void> },
  id: string,
  status: "active" | "paused",
  reason: string | null,
) {
  const before = await endpointOrThrow(ctx.tx, id);
  if (before.status === status) return endpointView(before);
  const [row] = await ctx.tx.update(webhookEndpoint).set({ status, pausedReason: reason, updatedAt: new Date() }).where(eq(webhookEndpoint.id, id)).returning();
  await ctx.audit({
    action: status === "paused" ? "integrations.webhook_pause" : "integrations.webhook_resume",
    subjectType: "webhook_endpoint",
    subjectId: id,
    before: { status: before.status, reason: before.pausedReason },
    after: { status, reason },
  });
  return endpointView(row!);
}

