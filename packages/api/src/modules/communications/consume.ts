import type { Transaction } from "@flowless/db";
import { message, optOut, template } from "@flowless/db/schema/communications";
import { callingCodeOf, MESSAGE_PURPOSES, parsePhone, type FallbackReason, type FallbackRoute, type MessagePurpose } from "@flowless/shared-types";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { readSetting } from "../../kernel/config-store";
import { defineConsumer } from "../../kernel/events";
import { enqueueJob } from "../../kernel/jobs";
import { notificationRequested } from "../../kernel/notification-store";
import { regionalSetting } from "../../kernel/regional";
import { deliverJob } from "./jobs";
import { publishStateChange, queueFallback } from "./store";

/*
 * Turns a `notification.requested` event into a message (N-01, N-04, K-07). Idempotent: the
 * message is unique per subject, channel and purpose, so a replay or a second delivery of the
 * event finds the row and stops. A recipient with no usable number, an opt-out, or a missing
 * template never reaches a provider: the notice is listed in the fallback queue with the reason.
 * Replays do nothing (effects outside the database must not repeat).
 */

/** Fills `{{field}}` from the event's data. Returns the missing field names when any is absent. */
export function renderTemplate(body: string, data: Record<string, unknown>): { text: string } | { missing: string[] } {
  const missing = new Set<string>();
  const text = body.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, field: string) => {
    const value = field.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), data);
    if (value === undefined || value === null || value === "") {
      missing.add(field);
      return "";
    }
    return String(value);
  });
  return missing.size ? { missing: [...missing] } : { text };
}

export function purposeOf(topic: string, data: Record<string, unknown>, templatePurpose?: MessagePurpose): MessagePurpose {
  const given = data.purpose;
  if (typeof given === "string" && (MESSAGE_PURPOSES as readonly string[]).includes(given)) return given as MessagePurpose;
  if (templatePurpose && templatePurpose !== "other") return templatePurpose;
  const t = topic.toLowerCase();
  if (t.includes("invoice")) return "invoice";
  if (t.includes("receipt")) return "receipt";
  if (t.includes("reminder")) return "reminder";
  if (t.includes("disconnect")) return "disconnection_notice";
  if (t.includes("reading")) return "reading_request";
  return "other";
}

async function templateFor(tx: Transaction, key: string, language: string, channel: "sms") {
  for (const lang of language === "en" ? ["en"] : [language, "en"]) {
    const [row] = await tx.select().from(template).where(and(eq(template.key, key), eq(template.language, lang), eq(template.channel, channel), eq(template.active, true)));
    if (row) return row;
  }
  return undefined;
}

export const notificationRequestedConsumer = defineConsumer({
  name: "communications.deliver_notification",
  module: "communications",
  event: notificationRequested,
  async handle(ctx, payload) {
    if (ctx.replay) return;
    const { tx, organizationId } = ctx;
    const subjectType = "notification";
    const subjectRef = payload.dedupeKey ?? ctx.eventId;
    const accountId = z.uuid().safeParse(payload.data.accountId).success ? (payload.data.accountId as string) : null;
    let purpose = purposeOf(payload.topic, payload.data);
    const fallback = (reason: FallbackReason, route: FallbackRoute, detail: string) => queueFallback(tx, organizationId, { subjectType, subjectRef, purpose, accountId, reason, route, detail });

    // Idempotency first: a message for this subject already exists.
    const [existing] = await tx
      .select({ id: message.id })
      .from(message)
      .where(and(eq(message.subjectType, subjectType), eq(message.subjectRef, subjectRef), eq(message.channel, payload.channel)));
    if (existing) return;

    // Only SMS has a provider so far; the other channels are listed, not dropped.
    if (payload.channel !== "sms") {
      await fallback("provider_unavailable", "portal", `No ${payload.channel} provider is available yet`);
      return;
    }

    const { locale } = (await readSetting(tx, regionalSetting)).value;
    const phone = payload.to.phone?.trim();
    if (!phone) {
      await fallback("no_phone", "print", payload.to.userId ? "The notice names a user, not a phone number" : "No phone number");
      return;
    }
    const parsed = parsePhone(phone, callingCodeOf(locale));
    if (parsed.kind === "placeholder") {
      await fallback("placeholder_phone", "print", "The phone number is a placeholder");
      return;
    }
    if (parsed.kind === "invalid") {
      await fallback("no_phone", "print", parsed.reason);
      return;
    }
    const recipient = parsed.digits;

    const [out] = await tx.select({ id: optOut.id }).from(optOut).where(and(eq(optOut.channel, "sms"), eq(optOut.address, recipient), isNull(optOut.liftedAt)));
    if (out) {
      await fallback("opted_out", "portal", "The recipient opted out of SMS");
      return;
    }

    const language = locale.split("-")[0]!.toLowerCase();
    const tpl = await templateFor(tx, payload.template, language, "sms");
    if (!tpl) {
      await fallback("no_template", "print", `No active SMS template "${payload.template}"`);
      return;
    }
    purpose = purposeOf(payload.topic, payload.data, tpl.purpose);
    const rendered = renderTemplate(tpl.body, payload.data);
    if ("missing" in rendered) {
      await fallback("no_template", "print", `Template "${tpl.key}" needs: ${rendered.missing.join(", ")}`);
      return;
    }

    const [created] = await tx
      .insert(message)
      .values({ organizationId, channel: "sms", purpose, subjectType, subjectRef, accountId, recipient, templateKey: tpl.key, language: tpl.language, body: rendered.text, nextAttemptAt: new Date() })
      .onConflictDoNothing()
      .returning();
    if (!created) return;
    await publishStateChange(tx, organizationId, created, null);
    await enqueueJob(tx, organizationId, deliverJob, { messageId: created.id }, { idempotencyKey: `communications.deliver:${created.id}` });
  },
});
