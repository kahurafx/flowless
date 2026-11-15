import { enqueueEvent, type Transaction } from "@flowless/db";
import { campaign, campaignMember, fallbackQueue, message } from "@flowless/db/schema/communications";
import { CAMPAIGN_KINDS, type CampaignKind, type CampaignStatus, type FallbackReason, type UnreachedReason } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { systemEnv, type UserActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { openDedupeKeys } from "../../kernel/exception-store";
import { chunks as chunk } from "../../kernel/chunk";
import { defineJob, enqueueJob } from "../../kernel/jobs";
import { accountContacts } from "../accounts";
import { cycleInvoiceFacts, type CycleInvoiceFact } from "../billing";
import { readingTasks, snapshotFor } from "../metering";
import { campaignChanged } from "./events";
import { holdKey } from "./deliver";
import { billReadyRule, remind, reminderSubjectRef, requestBill } from "./triggers";
import { triggersSetting } from "./settings";
import { BILL_TEMPLATE, READING_REMINDER_TEMPLATE } from "./templates";

/*
 * Campaigns (N-03): a run of one purpose over an expected set of accounts.
 * - `bill_ready`: the bill message for the invoices of a billing cycle's expected accounts. The expected set is
 *   Billing's `cycleInvoiceFacts`; the message is the same one the `communications.bill_ready` trigger asks for
 *   (subject invoice, ref = invoice id), so a campaign and the trigger can never send one invoice twice.
 * - `reading_reminder`: the reading reminder for a route's cycle. The expected set is Metering's eligibility
 *   snapshot; the message key is the one the route reminder job uses.
 * Preparing fixes the expected members (insert-only `campaign_member`). Running asks for each member's message
 * through `requestMessage`, whose unique key makes a re-run, a retry after a partial failure and two runs at once
 * send nothing twice. What happened to each member is never stored: `campaignView` derives the counts and the
 * reason for every expected account without a message on its way from the messages, the fallback queue, the open
 * hold exceptions and the settings as they are now.
 */

export const campaignInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bill_ready"), name: z.string().trim().min(1).max(200), cycleId: z.uuid() }),
  z.object({ kind: z.literal("reading_reminder"), name: z.string().trim().min(1).max(200), routeId: z.uuid(), cycleDate: z.iso.date() }),
]);
export type CampaignInput = z.infer<typeof campaignInput>;

type Audience = { kind: "bill_ready"; cycleId: string } | { kind: "reading_reminder"; routeId: string; cycleDate: string };

const audienceOf = (row: { audience: Record<string, unknown> }): Audience => row.audience as Audience;

async function campaignRow(tx: Transaction, id: string) {
  const [row] = await tx.select().from(campaign).where(eq(campaign.id, id));
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Campaign not found" });
  return row;
}

/** Creates a campaign and fixes its expected set from the other module's published reads. */
export async function createCampaign(env: UserActionEnv, input: CampaignInput) {
  const { tx, organizationId } = env;
  const licensed = await loadEntitlements(tx);
  let audience: Audience;
  let members: { accountId: string; subjectRef: string | null; label: string }[];
  if (input.kind === "bill_ready") {
    if (!licensed.includes("billing")) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Billing is not licensed, so there are no bills to send" });
    const facts = await cycleInvoiceFacts(tx, input.cycleId);
    if (!facts) throw new TRPCError({ code: "NOT_FOUND", message: "Billing cycle not found" });
    audience = { kind: "bill_ready", cycleId: input.cycleId };
    members = facts.accounts.map((a) => ({ accountId: a.accountId, subjectRef: null, label: "" }));
  } else {
    if (!licensed.includes("metering")) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Metering is not licensed, so there is no one to remind" });
    const snapshot = await snapshotFor(tx, input.routeId, input.cycleDate);
    if (!snapshot) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "There is no eligibility snapshot for that route and date" });
    audience = { kind: "reading_reminder", routeId: input.routeId, cycleDate: input.cycleDate };
    members = snapshot.rows.filter((r) => r.eligible).map((r) => ({ accountId: r.accountId, subjectRef: reminderSubjectRef(r.servicePointId, input.cycleDate), label: r.servicePointId }));
  }
  const [row] = await tx
    .insert(campaign)
    .values({
      organizationId,
      name: input.name,
      templateKey: input.kind === "bill_ready" ? BILL_TEMPLATE : READING_REMINDER_TEMPLATE,
      channel: "sms",
      purpose: input.kind === "bill_ready" ? "invoice" : "reading_request",
      audience,
      createdByUserId: env.actor.userId,
    })
    .returning();
  for (const part of chunk(members, 1000)) {
    await tx.insert(campaignMember).values(part.map((m) => ({ organizationId, campaignId: row!.id, accountId: m.accountId, subjectRef: m.subjectRef, label: m.label }))).onConflictDoNothing();
  }
  await env.audit({ action: "communications.campaign_create", subjectType: "campaign", subjectId: row!.id, after: { name: input.name, audience, expected: members.length } });
  await env.publish(campaignChanged, { campaignId: row!.id, kind: input.kind, status: "draft", expected: members.length });
  return { id: row!.id, kind: input.kind, expected: members.length };
}

export async function cancelCampaign(env: UserActionEnv, campaignId: string) {
  const row = await campaignRow(env.tx, campaignId);
  if (row.status === "cancelled") return { status: row.status };
  await env.tx.update(campaign).set({ status: "cancelled", updatedAt: new Date() }).where(eq(campaign.id, campaignId));
  await env.audit({ action: "communications.campaign_cancel", subjectType: "campaign", subjectId: campaignId, before: { status: row.status }, after: { status: "cancelled" } });
  return { status: "cancelled" as const };
}

/** Queues a run. Any number of runs may be queued; the message key keeps them from sending twice. */
export async function requestRun(env: UserActionEnv, campaignId: string) {
  const row = await campaignRow(env.tx, campaignId);
  if (row.status === "cancelled") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This campaign was cancelled" });
  await env.tx.update(campaign).set({ status: "running", updatedAt: new Date() }).where(eq(campaign.id, campaignId));
  await enqueueJob(env.tx, env.organizationId, runCampaignJob, { campaignId }, { createdByUserId: env.actor.userId });
  await env.audit({ action: "communications.campaign_run", subjectType: "campaign", subjectId: campaignId, before: { status: row.status }, after: { status: "running" } });
  return { queued: true };
}

export interface RunContext {
  organizationId: string;
  withTenant<T>(fn: (tx: Transaction) => Promise<T>): Promise<T>;
}
export interface RunSummary {
  requested: number;
  existing: number;
  listed: number;
  skipped: number;
  /** Members whose invoice type is switched off for bill messages (`billReady.invoiceTypes`): not expected to be messaged, not failures. */
  skippedInvoiceType: number;
  skippedReason: string;
}

/**
 * Asks for every member's message, a chunk of members per transaction. Safe to run again, and at the same time
 * as another run: the message key and the open-fallback key do the de-duplication, not a lock. `afterChunk` is a
 * seam for tests to fail a run part way.
 */
export async function runCampaign(ctx: RunContext, campaignId: string, options: { chunkSize?: number; afterChunk?: (index: number) => void | Promise<void> } = {}): Promise<RunSummary> {
  const summary: RunSummary = { requested: 0, existing: 0, listed: 0, skipped: 0, skippedInvoiceType: 0, skippedReason: "" };
  const plan = await ctx.withTenant(async (tx) => {
    const row = await campaignRow(tx, campaignId);
    if (row.status === "cancelled") return { stop: "The campaign was cancelled" } as const;
    const audience = audienceOf(row);
    const triggers = (await readSetting(tx, triggersSetting)).value;
    const enabled = audience.kind === "bill_ready" ? triggers.billReady.enabled : triggers.readingReminder.enabled;
    if (!enabled) return { stop: "The trigger for this kind of message is switched off in communications.triggers" } as const;
    const members = await tx.select().from(campaignMember).where(eq(campaignMember.campaignId, campaignId)).orderBy(campaignMember.accountId, campaignMember.label);
    const licensed = await loadEntitlements(tx);
    if (audience.kind === "bill_ready") {
      if (!licensed.includes("billing")) return { stop: "Billing is not licensed" } as const;
      const facts = await cycleInvoiceFacts(tx, audience.cycleId);
      const typeOn = await billReadyRule(tx, ctx.organizationId, triggers.billReady.invoiceTypes, (facts?.accounts ?? []).flatMap((a) => a.invoice?.invoiceTypeId ?? []));
      return { audience, members, typeOn, invoices: new Map((facts?.accounts ?? []).map((a) => [a.accountId, a] as const)) } as const;
    }
    if (!licensed.includes("metering")) return { stop: "Metering is not licensed" } as const;
    const snapshot = await snapshotFor(tx, audience.routeId, audience.cycleDate);
    const tasks = snapshot ? await readingTasks(tx, snapshot) : [];
    return { audience, members, tasks: new Map(tasks.map((t) => [t.servicePointId, t.state] as const)) } as const;
  });
  if ("stop" in plan) {
    summary.skippedReason = plan.stop ?? "";
    return summary;
  }

  const tally = (outcome: { kind: string }) => {
    if (outcome.kind === "queued") summary.requested += 1;
    else if (outcome.kind === "exists") summary.existing += 1;
    else summary.listed += 1;
  };
  let index = 0;
  for (const part of chunk(plan.members, options.chunkSize ?? 200)) {
    await ctx.withTenant(async (tx) => {
      for (const m of part) {
        if (plan.audience.kind === "bill_ready") {
          const fact = (plan as { invoices: Map<string, CycleInvoiceFact> }).invoices.get(m.accountId);
          const invoice = fact?.invoice;
          if (!invoice) {
            summary.skipped += 1;
            continue;
          }
          if (!(plan as { typeOn: (id: string | null) => boolean }).typeOn(invoice.invoiceTypeId)) {
            summary.skippedInvoiceType += 1;
            continue;
          }
          tally(await requestBill(tx, ctx.organizationId, { accountId: m.accountId, invoiceId: invoice.id, number: invoice.number, total: invoice.total.toString(), currency: invoice.currency, issuedOn: invoice.issuedOn, dueOn: invoice.dueOn, campaignId }));
        } else {
          const state = (plan as { tasks: Map<string, string> }).tasks.get(m.label);
          if (state !== "to_read") {
            summary.skipped += 1;
            continue;
          }
          tally(await remind(tx, ctx.organizationId, { accountId: m.accountId, servicePointId: m.label, cycleDate: plan.audience.cycleDate, campaignId }));
        }
      }
    });
    await options.afterChunk?.(index);
    index += 1;
  }

  await ctx.withTenant(async (tx) => {
    const [row] = await tx.update(campaign).set({ status: "completed", updatedAt: new Date() }).where(and(eq(campaign.id, campaignId), eq(campaign.status, "running"))).returning();
    if (!row) return;
    const env = systemEnv(tx, ctx.organizationId);
    await env.audit({ action: "communications.campaign_completed", subjectType: "campaign", subjectId: campaignId, after: { ...summary } });
    await enqueueEvent(tx, { organizationId: ctx.organizationId, type: campaignChanged.type, version: campaignChanged.version, payload: campaignChanged.schema.parse({ campaignId, kind: audienceOf(row).kind, status: "completed", expected: plan.members.length }) });
  });
  return summary;
}

/** The worker half: a failure rolls back its chunk, becomes a visible JOB_FAILURE exception after the retries, and a re-run picks up where it stopped. */
export const runCampaignJob = defineJob({
  type: "communications.run_campaign",
  module: "communications",
  label: "Campaign run",
  maxAttempts: 3,
  schema: z.object({ campaignId: z.uuid() }),
  run: (ctx, { campaignId }) => runCampaign(ctx, campaignId),
});

export const campaignListInput = z.object({ limit: z.number().int().min(1).max(200).default(50) });

export async function listCampaigns(tx: Transaction, input: z.infer<typeof campaignListInput>) {
  const rows = await tx.select().from(campaign).orderBy(desc(campaign.createdAt), desc(campaign.id)).limit(input.limit);
  if (rows.length === 0) return [];
  const sizes = await tx
    .select({ campaignId: campaignMember.campaignId, n: count() })
    .from(campaignMember)
    .where(inArray(campaignMember.campaignId, rows.map((r) => r.id)))
    .groupBy(campaignMember.campaignId);
  const expected = new Map(sizes.map((s) => [s.campaignId, s.n]));
  return rows.map((r) => ({ id: r.id, name: r.name, kind: audienceOf(r).kind as CampaignKind, status: r.status as CampaignStatus, expected: expected.get(r.id) ?? 0, createdAt: r.createdAt, updatedAt: r.updatedAt }));
}

export const campaignViewInput = z.object({ campaignId: z.uuid(), limit: z.number().int().min(1).max(500).default(100), offset: z.number().int().min(0).default(0) });

export interface UnreachedAccount {
  accountId: string;
  accountNumber: string | null;
  customerName: string | null;
  label: string;
  subjectRef: string | null;
  reason: UnreachedReason;
  detail: string;
  messageId: string | null;
}

const FALLBACK_TO_UNREACHED: Record<FallbackReason, UnreachedReason> = {
  no_phone: "no_phone",
  placeholder_phone: "placeholder_phone",
  no_email: "no_phone",
  opted_out: "opted_out",
  wallet_empty: "wallet_hold",
  delivery_failed: "failed",
  no_template: "no_template",
  provider_unavailable: "provider_unavailable",
};

/**
 * The campaign with its counts and every expected account that has no message on its way, each with its reason.
 * Everything is computed now from the messages, fallback entries, hold exceptions and settings.
 */
export async function campaignView(tx: Transaction, input: z.infer<typeof campaignViewInput>) {
  const row = await campaignRow(tx, input.campaignId);
  const audience = audienceOf(row);
  const members = await tx.select().from(campaignMember).where(eq(campaignMember.campaignId, row.id)).orderBy(campaignMember.accountId, campaignMember.label);
  const licensed = await loadEntitlements(tx);
  const triggers = (await readSetting(tx, triggersSetting)).value;
  const triggerOn = audience.kind === "bill_ready" ? triggers.billReady.enabled : triggers.readingReminder.enabled;

  // What each member's message is about, as of now.
  let invoices = new Map<string, CycleInvoiceFact>();
  let tasks = new Map<string, string>();
  if (audience.kind === "bill_ready" && licensed.includes("billing")) {
    const facts = await cycleInvoiceFacts(tx, audience.cycleId);
    invoices = new Map((facts?.accounts ?? []).map((a) => [a.accountId, a] as const));
  }
  if (audience.kind === "reading_reminder" && licensed.includes("metering")) {
    const snapshot = await snapshotFor(tx, audience.routeId, audience.cycleDate);
    tasks = new Map((snapshot ? await readingTasks(tx, snapshot) : []).map((t) => [t.servicePointId, t.state] as const));
  }
  const typeOn = audience.kind === "bill_ready" ? await billReadyRule(tx, row.organizationId, triggers.billReady.invoiceTypes, [...invoices.values()].flatMap((a) => a.invoice?.invoiceTypeId ?? [])) : () => true;
  const subjectType = audience.kind === "bill_ready" ? "invoice" : "reading_reminder";
  const refOf = (m: (typeof members)[number]) => (audience.kind === "bill_ready" ? (invoices.get(m.accountId)?.invoice?.id ?? null) : m.subjectRef);

  const refs = [...new Set(members.flatMap((m) => refOf(m) ?? []))];
  const messages = new Map<string, typeof message.$inferSelect>();
  const fallbacks = new Map<string, typeof fallbackQueue.$inferSelect>();
  for (const part of chunk(refs, 5000)) {
    for (const msg of await tx.select().from(message).where(and(eq(message.subjectType, subjectType), eq(message.channel, "sms"), eq(message.purpose, row.purpose as typeof message.$inferSelect.purpose), inArray(message.subjectRef, part)))) messages.set(msg.subjectRef, msg);
    for (const fb of await tx.select().from(fallbackQueue).where(and(eq(fallbackQueue.subjectType, subjectType), eq(fallbackQueue.purpose, row.purpose as typeof fallbackQueue.$inferSelect.purpose), inArray(fallbackQueue.subjectRef, part))).orderBy(fallbackQueue.createdAt)) fallbacks.set(fb.subjectRef, fb);
  }
  const holds = await openDedupeKeys(tx, "communications.hold:");

  const counts = { expected: members.length, generated: 0, queued: 0, sent: 0, delivered: 0, failed: 0, skippedInvoiceType: 0 };
  const unreached: Omit<UnreachedAccount, "accountNumber" | "customerName">[] = [];
  for (const m of members) {
    const ref = refOf(m);
    const msg = ref ? messages.get(ref) : undefined;
    const base = { accountId: m.accountId, label: m.label, subjectRef: ref };
    if (msg) {
      counts.generated += 1;
      if (msg.status === "queued") counts.queued += 1;
      if (msg.status === "submitted" || msg.status === "delivered") counts.sent += 1;
      if (msg.status === "delivered") counts.delivered += 1;
      if (msg.status === "failed") counts.failed += 1;
      if (msg.status === "failed") unreached.push({ ...base, reason: "failed", detail: msg.lastError ?? "Delivery failed", messageId: msg.id });
      else if (msg.status === "queued" && holds.has(holdKey("wallet"))) unreached.push({ ...base, reason: "wallet_hold", detail: "Held: the SMS wallet cannot cover a message", messageId: msg.id });
      else if (msg.status === "queued" && holds.has(holdKey("provider"))) unreached.push({ ...base, reason: "provider_unavailable", detail: "Held: no SMS provider is set up", messageId: msg.id });
      continue;
    }
    // An invoice type switched off for bill messages gets no message by design: counted as skipped (`expected` stays the prepared member count), not unreached.
    if (audience.kind === "bill_ready" && ref && !typeOn(invoices.get(m.accountId)?.invoice?.invoiceTypeId ?? null)) {
      counts.skippedInvoiceType += 1;
      continue;
    }
    const fb = ref ? fallbacks.get(ref) : undefined;
    if (audience.kind === "bill_ready" && !ref) {
      const outcome = invoices.get(m.accountId)?.outcome;
      unreached.push({ ...base, reason: "not_yet_generated", detail: outcome ? `The cycle's latest outcome for this account is ${outcome}; no invoice` : "The account has no invoice in the cycle yet", messageId: null });
    } else if (fb) {
      unreached.push({ ...base, reason: FALLBACK_TO_UNREACHED[fb.reason], detail: `${fb.detail || fb.reason} (goes to ${fb.route}${fb.resolvedAt ? ", handled" : ""})`, messageId: null });
    } else if (!triggerOn) {
      unreached.push({ ...base, reason: "trigger_disabled", detail: "The trigger is switched off in communications.triggers", messageId: null });
    } else if (audience.kind === "reading_reminder" && tasks.get(m.label) && tasks.get(m.label) !== "to_read") {
      unreached.push({ ...base, reason: "already_read", detail: `The reading task is ${tasks.get(m.label)}`, messageId: null });
    } else if (row.status === "draft") {
      unreached.push({ ...base, reason: "not_run", detail: "The campaign has not been run", messageId: null });
    } else {
      unreached.push({ ...base, reason: "not_requested", detail: "The run did not reach this account yet (a run may still be in progress)", messageId: null });
    }
  }

  const page = unreached.slice(input.offset, input.offset + input.limit);
  const contacts = licensed.includes("accounts") ? await accountContacts(tx, [...new Set(page.map((p) => p.accountId))]) : new Map();
  const byReason: Partial<Record<UnreachedReason, number>> = {};
  for (const u of unreached) byReason[u.reason] = (byReason[u.reason] ?? 0) + 1;
  return {
    campaign: { id: row.id, name: row.name, kind: audience.kind, status: row.status as CampaignStatus, audience, createdAt: row.createdAt, updatedAt: row.updatedAt },
    counts: { ...counts, unreached: unreached.length },
    byReason,
    unreached: page.map((p): UnreachedAccount => ({ ...p, accountNumber: contacts.get(p.accountId)?.number ?? null, customerName: contacts.get(p.accountId)?.customerName ?? null })),
  };
}

export { CAMPAIGN_KINDS };
