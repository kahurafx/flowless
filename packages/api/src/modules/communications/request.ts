import type { Transaction } from "@flowless/db";
import { message, optOut, template } from "@flowless/db/schema/communications";
import { callingCodeOf, parsePhone, type FallbackReason, type FallbackRoute, type MessageChannel, type MessagePurpose } from "@flowless/shared-types";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { readSetting } from "../../kernel/config-store";
import { enqueueJob } from "../../kernel/jobs";
import { memberPhone } from "../../kernel/member-phone";
import { regionalSetting } from "../../kernel/regional";
import { deliverJob } from "./jobs";
import { purposeOf, renderTemplate } from "./render";
import { raiseStaffSms } from "./staff";
import { publishStateChange, queueFallback } from "./store";
import { catalogEntry } from "./templates";

/*
 * Asking Communications for one message (N-01, N-04). The delivery consumer (a kernel
 * `notification.requested`) and the module's own triggers (bill ready, reading reminder) both come
 * here, so the rules are one set: the message is unique per subject and channel, a recipient with no
 * usable number, an opt-out, or a missing template never reaches a provider and is listed in the
 * fallback queue with the reason. A request naming a member (`to.userId`) is a staff message: the
 * number is looked up when none is given, and what cannot be sent becomes an exception instead
 * (`staff.ts`). Runs inside the caller's tenant transaction; repeating a request makes no second message.
 */

export interface MessageRequest {
  subjectType: string;
  subjectRef: string;
  channel: MessageChannel;
  to: { phone?: string | null | undefined; userId?: string | null | undefined; email?: string | null | undefined };
  /** The template name (`communications.template.key`). */
  template: string;
  topic: string;
  data: Record<string, unknown>;
  accountId?: string | null;
  /** Fixes the purpose; otherwise it comes from the data, the template or the topic. */
  purpose?: MessagePurpose;
  /** The campaign this request belongs to (N-03); kept on the message and the fallback entry. */
  campaignId?: string | null;
}

export type RequestOutcome =
  | { kind: "queued"; messageId: string }
  | { kind: "exists" }
  | { kind: "fallback"; reason: FallbackReason }
  /** A staff message that cannot be sent: an exception, not a fallback entry. */
  | { kind: "unsendable"; reason: FallbackReason };

async function templateFor(tx: Transaction, key: string, language: string, channel: MessageChannel) {
  for (const lang of language === "en" ? ["en"] : [language, "en"]) {
    const [row] = await tx.select().from(template).where(and(eq(template.key, key), eq(template.language, lang), eq(template.channel, channel), eq(template.active, true)));
    if (row) return row;
  }
  const entry = catalogEntry(key);
  if (channel !== "sms" || !entry?.builtIn) return undefined;
  const lang = language === "sw" ? "sw" : "en";
  // A saved text that was switched off is a decision: the built-in one does not replace it.
  const [saved] = await tx.select({ id: template.id }).from(template).where(and(eq(template.key, key), eq(template.channel, channel), inArray(template.language, [lang, "en"]))).limit(1);
  return saved ? undefined : { key, language: lang, body: entry.defaults[lang], purpose: entry.purpose };
}

export async function requestMessage(tx: Transaction, organizationId: string, req: MessageRequest): Promise<RequestOutcome> {
  const { subjectType, subjectRef } = req;
  const accountId = req.accountId ?? null;
  let purpose = req.purpose ?? purposeOf(req.topic, req.data);
  const staffUserId = req.to.userId ?? null;
  const fallback = async (reason: FallbackReason, route: FallbackRoute, detail: string): Promise<RequestOutcome> => {
    if (staffUserId) {
      await raiseStaffSms(tx, organizationId, staffUserId, reason, detail);
      return { kind: "unsendable", reason };
    }
    await queueFallback(tx, organizationId, { subjectType, subjectRef, purpose, accountId, campaignId: req.campaignId ?? null, reason, route, detail });
    return { kind: "fallback", reason };
  };

  // Idempotency first: a message for this subject already exists.
  const [existing] = await tx
    .select({ id: message.id })
    .from(message)
    .where(and(eq(message.subjectType, subjectType), eq(message.subjectRef, subjectRef), eq(message.channel, req.channel)));
  if (existing) return { kind: "exists" };

  // Only SMS has a provider so far; the other channels are listed, not dropped.
  if (req.channel !== "sms") return fallback("provider_unavailable", "portal", `No ${req.channel} provider is available yet`);

  const { locale } = (await readSetting(tx, regionalSetting)).value;
  const phone = req.to.phone?.trim() || (staffUserId ? await memberPhone(tx, staffUserId) : null);
  if (!phone) return fallback("no_phone", "print", staffUserId ? "No phone number is saved for this member. They can add it themselves, or someone who manages staff accounts can." : "No phone number");
  const parsed = parsePhone(phone, callingCodeOf(locale));
  if (parsed.kind === "placeholder") return fallback("placeholder_phone", "print", "The phone number is a placeholder");
  if (parsed.kind === "invalid") return fallback("no_phone", "print", parsed.reason);
  const recipient = parsed.digits;

  const [out] = await tx.select({ id: optOut.id }).from(optOut).where(and(eq(optOut.channel, "sms"), eq(optOut.address, recipient), isNull(optOut.liftedAt)));
  if (out) return fallback("opted_out", "portal", "The recipient opted out of SMS");

  const language = locale.split("-")[0]!.toLowerCase();
  const tpl = await templateFor(tx, req.template, language, "sms");
  if (!tpl) return fallback("no_template", "print", `No active SMS template "${req.template}"`);
  purpose = req.purpose ?? purposeOf(req.topic, req.data, tpl.purpose);
  const rendered = renderTemplate(tpl.body, req.data);
  if ("missing" in rendered) return fallback("no_template", "print", `Template "${tpl.key}" needs: ${rendered.missing.join(", ")}`);

  const [created] = await tx
    .insert(message)
    .values({ organizationId, channel: "sms", purpose, subjectType, subjectRef, campaignId: req.campaignId ?? null, accountId, recipientUserId: staffUserId, recipient, templateKey: tpl.key, language: tpl.language, body: rendered.text, nextAttemptAt: new Date() })
    .onConflictDoNothing()
    .returning();
  if (!created) return { kind: "exists" };
  await publishStateChange(tx, organizationId, created, null);
  await enqueueJob(tx, organizationId, deliverJob, { messageId: created.id }, { idempotencyKey: `communications.deliver:${created.id}` });
  return { kind: "queued", messageId: created.id };
}
