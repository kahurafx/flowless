import { callbackInbox, callbackResult } from "@flowless/db/schema/payments";
import { paymentEvent } from "@flowless/db/schema/payments";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { systemEnv } from "../../kernel/action-env";
import { defineJob } from "../../kernel/jobs";
import { loadCredentials } from "./credentials";
import { ingestPayment } from "./ingest";
import { adapterFor } from "./providers";
import { latestTransition, moveTo } from "./store";

/*
 * The worker half of a provider callback (NF-20, NF-24): reads the inbox row the route handler
 * stored, lets the provider's adapter normalize it, and hands it to `ingestPayment` inside the
 * organization's transaction. Safe to run again: the result row is unique per inbox row and
 * `ingestPayment` de-duplicates by reference. Anything that throws is retried with backoff by
 * the job runner and, after the last attempt, becomes a JOB_FAILURE exception.
 */
export const processCallbackJob = defineJob({
  type: "payments.process_callback",
  module: "payments",
  label: "Payment callback",
  maxAttempts: 6,
  schema: z.object({ inboxId: z.uuid() }),
  async run(ctx, { inboxId }) {
    return ctx.withTenant(async (tx) => {
      const [done] = await tx.select().from(callbackResult).where(eq(callbackResult.inboxId, inboxId));
      if (done) return { outcome: done.outcome, replay: true };
      const [inbox] = await tx.select().from(callbackInbox).where(eq(callbackInbox.id, inboxId));
      if (!inbox) throw new Error(`Callback ${inboxId} is not in the inbox`);
      const adapter = adapterFor(inbox.provider);
      const loaded = await loadCredentials(tx, ctx.organizationId, inbox.provider);
      if (!adapter || !loaded) throw new Error(`No ${inbox.provider} credentials to read callback ${inboxId} with`);

      const parsed = adapter.parse(loaded.credentials, { kind: inbox.kind, rawBody: inbox.rawBody, headers: {}, now: inbox.receivedAt });
      const env = systemEnv(tx, ctx.organizationId);
      const record = async (outcome: "processed" | "ignored", paymentEventId: string | null, detail: Record<string, unknown>) => {
        await tx.insert(callbackResult).values({ organizationId: ctx.organizationId, inboxId, outcome, paymentEventId, detail });
        return { outcome, paymentEventId };
      };

      if (parsed.type === "payment") {
        const result = await ingestPayment(env, parsed.payment);
        return record("processed", result.eventId, { ingest: result.outcome, state: result.state });
      }
      if (parsed.type === "push_failed") {
        const [event] = await tx
          .select()
          .from(paymentEvent)
          .where(and(eq(paymentEvent.channel, parsed.channel), eq(paymentEvent.providerReference, parsed.providerReference), isNull(paymentEvent.duplicateOfEventId)));
        const last = event ? await latestTransition(tx, event.id) : undefined;
        if (!event || (last?.toState !== "initiated" && last?.toState !== "pending")) {
          return record("ignored", event?.id ?? null, { reason: "No push awaiting this result", providerReason: parsed.reason });
        }
        await moveTo(env, event, "failed", { reason: parsed.reason, detail: { providerReference: parsed.providerReference } });
        return record("processed", event.id, { failed: parsed.reason });
      }
      return record("ignored", null, { reason: parsed.reason });
    });
  },
});
