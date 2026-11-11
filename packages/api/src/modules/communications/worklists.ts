import type { Transaction } from "@flowless/db";
import { fallbackQueue, message, optOut } from "@flowless/db/schema/communications";
import { FALLBACK_ROUTES, MESSAGE_CHANNELS, callingCodeOf, parsePhone, type MessageChannel } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv, UserActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { resolveByDedupeKey } from "../../kernel/exception-store";
import { enqueueJob } from "../../kernel/jobs";
import { regionalSetting } from "../../kernel/regional";
import { accountContacts } from "../accounts";
import { deliverJob } from "./jobs";
import { optOutChanged, resendRequested } from "./events";
import { triggersSetting } from "./settings";
import { failureKey, moveMessage, publishStateChange } from "./store";

/*
 * What staff do with messages that did not go out (N-01, N-04, N-07): work the fallback queue by
 * route (portal, email, print list, technician delivery) and mark entries done, export the print
 * list, retry a failed message, resend a bill message a customer asked for, and manage opt-outs.
 * An opted-out recipient is never sent to: the consumer, the delivery job and the retry all check.
 */

// --- fallback queue ---

export const fallbackListInput = z.object({
  route: z.enum(FALLBACK_ROUTES).optional(),
  state: z.enum(["open", "resolved", "all"]).default("open"),
  limit: z.number().int().min(1).max(500).default(100),
});

export async function listFallbackEntries(tx: Transaction, input: z.infer<typeof fallbackListInput>) {
  return tx
    .select({
      id: fallbackQueue.id,
      subjectType: fallbackQueue.subjectType,
      subjectRef: fallbackQueue.subjectRef,
      purpose: fallbackQueue.purpose,
      accountId: fallbackQueue.accountId,
      messageId: fallbackQueue.messageId,
      reason: fallbackQueue.reason,
      route: fallbackQueue.route,
      detail: fallbackQueue.detail,
      createdAt: fallbackQueue.createdAt,
      resolvedAt: fallbackQueue.resolvedAt,
      resolution: fallbackQueue.resolution,
    })
    .from(fallbackQueue)
    .where(and(input.route ? eq(fallbackQueue.route, input.route) : undefined, input.state === "open" ? isNull(fallbackQueue.resolvedAt) : input.state === "resolved" ? isNotNull(fallbackQueue.resolvedAt) : undefined))
    .orderBy(input.state === "resolved" ? desc(fallbackQueue.resolvedAt) : asc(fallbackQueue.createdAt), asc(fallbackQueue.id))
    .limit(input.limit);
}

export const resolveFallbackInput = z.object({
  ids: z.array(z.uuid()).min(1).max(500),
  /** What was done: "printed and delivered", "told by the technician". */
  resolution: z.string().trim().min(1).max(300),
});

/** Marks open entries done. Entries already resolved or unknown are left alone; returns how many were resolved. */
export async function resolveFallback(env: UserActionEnv, input: z.infer<typeof resolveFallbackInput>): Promise<{ resolved: number }> {
  const rows = await env.tx
    .update(fallbackQueue)
    .set({ resolvedAt: new Date(), resolvedByUserId: env.actor.userId, resolution: input.resolution })
    .where(and(inArray(fallbackQueue.id, input.ids), isNull(fallbackQueue.resolvedAt)))
    .returning({ id: fallbackQueue.id });
  if (rows.length) await env.audit({ action: "communications.fallback_resolve", subjectType: "fallback", subjectId: rows[0]!.id, after: { ids: rows.map((r) => r.id), resolution: input.resolution } });
  return { resolved: rows.length };
}

const csvCell = (value: string) => {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export interface PrintRow {
  id: string;
  accountNumber: string;
  customerName: string;
  purpose: string;
  reason: string;
  detail: string;
  queuedAt: string;
}

/**
 * N-04: the open entries of one route as a list to print or hand to a technician, with the
 * account number and customer name where Accounts is licensed (otherwise the subject reference),
 * and the same as CSV. Reading does not resolve anything.
 */
export async function printList(tx: Transaction, input: { route: (typeof FALLBACK_ROUTES)[number]; limit: number }) {
  const entries = await listFallbackEntries(tx, { route: input.route, state: "open", limit: input.limit });
  const ids = [...new Set(entries.map((e) => e.accountId).filter((x): x is string => !!x))];
  const people = (await loadEntitlements(tx)).includes("accounts") ? await accountContacts(tx, ids) : new Map();
  const rows: PrintRow[] = entries.map((e) => {
    const who = e.accountId ? people.get(e.accountId) : undefined;
    return { id: e.id, accountNumber: who?.number ?? "", customerName: who?.customerName ?? "", purpose: e.purpose, reason: e.reason, detail: e.detail || e.subjectRef, queuedAt: e.createdAt.toISOString() };
  });
  const header = ["Account", "Customer", "Notice", "Reason", "Detail", "Queued"];
  const csv = [header, ...rows.map((r) => [r.accountNumber, r.customerName, r.purpose, r.reason, r.detail, r.queuedAt])].map((line) => line.map(csvCell).join(",")).join("\r\n");
  return { route: input.route, rows, csv: `\uFEFF${csv}\r\n` };
}

// --- retry and resend ---

async function lock(tx: Transaction, messageId: string) {
  const rows = await tx.execute<{ id: string }>(sql`select id from communications.message where id = ${messageId} for update`);
  if (rows.length === 0) throw new TRPCError({ code: "NOT_FOUND", message: "Message not found" });
  const [row] = await tx.select().from(message).where(eq(message.id, messageId));
  return row!;
}

async function assertNotOptedOut(tx: Transaction, channel: MessageChannel, address: string) {
  const [out] = await tx.select({ id: optOut.id }).from(optOut).where(and(eq(optOut.channel, channel), eq(optOut.address, address), isNull(optOut.liftedAt)));
  if (out) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The recipient opted out; lift the opt-out first" });
}

/**
 * N-01, N-03: another attempt at a failed message. It is the same message (same key), so nothing
 * is duplicated: failed -> queued through the state guard, attempts back to zero, the delivery job
 * queued, the failure exception and the fallback entry for it resolved. The wallet is charged once
 * per message, so a message already charged is not charged again. A message that is not failed, or
 * whose recipient opted out, is refused.
 */
export async function retryMessage(env: UserActionEnv, messageId: string) {
  const row = await lock(env.tx, messageId);
  if (row.status !== "failed") throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Only a failed message can be retried; this one is ${row.status}` });
  await assertNotOptedOut(env.tx, row.channel, row.recipient);
  const queued = await moveMessage(env.tx, env.organizationId, row, "queued", { attempts: 0, nextAttemptAt: new Date(), lastError: null });
  if (!queued) throw new TRPCError({ code: "CONFLICT", message: "The message changed; reload it" });
  await resolveByDedupeKey(env.tx, failureKey(row.id), "The message was queued for another attempt");
  await env.tx
    .update(fallbackQueue)
    .set({ resolvedAt: new Date(), resolvedByUserId: env.actor.userId, resolution: "Retried" })
    .where(and(eq(fallbackQueue.messageId, row.id), isNull(fallbackQueue.resolvedAt)));
  await enqueueJob(env.tx, env.organizationId, deliverJob, { messageId: row.id }, { idempotencyKey: `communications.deliver:${row.id}:retry:${row.updatedAt.getTime()}` });
  await env.audit({ action: "communications.message_retry", subjectType: "message", subjectId: row.id, before: { status: "failed", attempts: row.attempts, lastError: row.lastError }, after: { status: "queued" } });
  return { id: row.id, status: queued.status };
}

/**
 * N-01: sends a bill message again because the customer asked. A new message under the key
 * `<invoice>#resend-<n>`, same text, to the same number (or the `phone` given), limited by the
 * `communications.triggers` setting (`resend.allowed`, `maxPerInvoice`). Billing the customer for it
 * is `resend.chargeCustomer`, off by default; this module only says so in `communications.resend_requested`.
 */
export async function resendBill(env: UserActionEnv, input: { messageId: string; phone?: string | undefined }) {
  const cfg = (await readSetting(env.tx, triggersSetting)).value.resend;
  if (!cfg.allowed) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Resending bill messages is switched off for this organization" });
  const original = await lock(env.tx, input.messageId);
  if (original.purpose !== "invoice" || original.subjectType !== "invoice" || original.subjectRef.includes("#resend-")) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Only the original bill message of an invoice can be resent" });
  }
  if (original.channel !== "sms") throw new TRPCError({ code: "BAD_REQUEST", message: "Only SMS can be resent" });
  let recipient = original.recipient;
  if (input.phone) {
    const parsed = parsePhone(input.phone, callingCodeOf((await readSetting(env.tx, regionalSetting)).value.locale));
    if (parsed.kind !== "valid") throw new TRPCError({ code: "BAD_REQUEST", message: parsed.kind === "invalid" ? parsed.reason : "That phone number is a placeholder" });
    recipient = parsed.digits;
  }
  await assertNotOptedOut(env.tx, "sms", recipient);
  const counted = (await env.tx.execute<{ n: number }>(sql`select count(*)::int as n from communications.message where subject_type = 'invoice' and subject_ref like ${`${original.subjectRef}#resend-%`} and channel = 'sms' and purpose = 'invoice'`));
  const n = counted[0]?.n ?? 0;
  if (n >= cfg.maxPerInvoice) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `This bill has already been resent ${n} time${n === 1 ? "" : "s"}, the most allowed` });
  const [created] = await env.tx
    .insert(message)
    .values({
      organizationId: env.organizationId,
      channel: "sms",
      purpose: "invoice",
      subjectType: "invoice",
      subjectRef: `${original.subjectRef}#resend-${n + 1}`,
      accountId: original.accountId,
      recipient,
      templateKey: original.templateKey,
      language: original.language,
      body: original.body,
      nextAttemptAt: new Date(),
    })
    .onConflictDoNothing()
    .returning();
  if (!created) throw new TRPCError({ code: "CONFLICT", message: "A resend is already under way; try again" });
  await publishStateChange(env.tx, env.organizationId, created, null);
  await enqueueJob(env.tx, env.organizationId, deliverJob, { messageId: created.id }, { idempotencyKey: `communications.deliver:${created.id}` });
  await env.publish(resendRequested, { messageId: created.id, originalMessageId: original.id, subjectRef: original.subjectRef, accountId: original.accountId, chargeCustomer: cfg.chargeCustomer });
  await env.audit({ action: "communications.bill_resend", subjectType: "message", subjectId: created.id, after: { originalMessageId: original.id, chargeCustomer: cfg.chargeCustomer } });
  return { id: created.id, chargeCustomer: cfg.chargeCustomer };
}

// --- opt-outs ---

export const optOutInput = z.object({ channel: z.enum(MESSAGE_CHANNELS).default("sms"), address: z.string().trim().min(3).max(200), reason: z.string().trim().max(300).default("") });
export const optOutListInput = z.object({ channel: z.enum(MESSAGE_CHANNELS).optional(), active: z.boolean().default(true), limit: z.number().int().min(1).max(500).default(100) });

/** A phone as 254 digits, an email lower-cased; BAD_REQUEST when neither. */
export async function normalizeAddress(tx: Transaction, channel: MessageChannel, raw: string): Promise<string> {
  if (channel === "email") {
    if (!z.email().safeParse(raw).success) throw new TRPCError({ code: "BAD_REQUEST", message: "That is not a valid email address" });
    return raw.toLowerCase();
  }
  const parsed = parsePhone(raw, callingCodeOf((await readSetting(tx, regionalSetting)).value.locale));
  if (parsed.kind !== "valid") throw new TRPCError({ code: "BAD_REQUEST", message: parsed.kind === "invalid" ? parsed.reason : "That phone number is a placeholder" });
  return parsed.digits;
}

export async function listOptOuts(tx: Transaction, input: z.infer<typeof optOutListInput>) {
  return tx
    .select()
    .from(optOut)
    .where(and(input.channel ? eq(optOut.channel, input.channel) : undefined, input.active ? isNull(optOut.liftedAt) : undefined))
    .orderBy(desc(optOut.createdAt), asc(optOut.id))
    .limit(input.limit);
}

/** Records an opt-out; one active row per address and channel, so repeating does nothing. Messages queued for the address are failed with an `opted_out` entry when the delivery job meets them. */
export async function addOptOut(env: ActionEnv, input: { channel: MessageChannel; address: string; reason: string; source: "staff" | "inbound" }): Promise<{ created: boolean }> {
  const [row] = await env.tx.insert(optOut).values({ organizationId: env.organizationId, channel: input.channel, address: input.address, reason: input.reason }).onConflictDoNothing().returning({ id: optOut.id });
  if (!row) return { created: false };
  await env.audit({ action: "communications.opt_out_add", subjectType: "opt_out", subjectId: row.id, after: { channel: input.channel, address: input.address, source: input.source } });
  await env.publish(optOutChanged, { channel: input.channel, address: input.address, optedOut: true, source: input.source });
  return { created: true };
}

export async function liftOptOut(env: ActionEnv, input: { channel: MessageChannel; address: string; source: "staff" | "inbound" }): Promise<{ lifted: boolean }> {
  const rows = await env.tx
    .update(optOut)
    .set({ liftedAt: new Date() })
    .where(and(eq(optOut.channel, input.channel), eq(optOut.address, input.address), isNull(optOut.liftedAt)))
    .returning({ id: optOut.id });
  if (rows.length === 0) return { lifted: false };
  await env.audit({ action: "communications.opt_out_lift", subjectType: "opt_out", subjectId: rows[0]!.id, after: { channel: input.channel, address: input.address, source: input.source } });
  await env.publish(optOutChanged, { channel: input.channel, address: input.address, optedOut: false, source: input.source });
  return { lifted: true };
}

/** Which keyword list a whole inbound text matches (case-insensitive, trimmed, inner spaces collapsed). */
export function keywordAction(text: string, cfg: { optOutKeywords: readonly string[]; optInKeywords: readonly string[] }): "opt_out" | "opt_in" | null {
  const t = text.trim().replace(/\s+/g, " ").toUpperCase();
  if (cfg.optOutKeywords.some((k) => k.toUpperCase() === t)) return "opt_out";
  if (cfg.optInKeywords.some((k) => k.toUpperCase() === t)) return "opt_in";
  return null;
}

/** Handles one inbound SMS: STOP-style text opts the sender out, START-style text lifts it. Anything else is ignored. */
export async function handleInboundSms(env: ActionEnv, input: { from: string; text: string }): Promise<"opted_out" | "opted_in" | "ignored" | "unreadable"> {
  const parsed = parsePhone(input.from, callingCodeOf((await readSetting(env.tx, regionalSetting)).value.locale));
  if (parsed.kind !== "valid") return "unreadable";
  const action = keywordAction(input.text, (await readSetting(env.tx, triggersSetting)).value);
  if (action === "opt_out") {
    await addOptOut(env, { channel: "sms", address: parsed.digits, reason: `Replied ${input.text.trim().slice(0, 30)}`, source: "inbound" });
    return "opted_out";
  }
  if (action === "opt_in") {
    await liftOptOut(env, { channel: "sms", address: parsed.digits, source: "inbound" });
    return "opted_in";
  }
  return "ignored";
}

