import type { Transaction } from "@flowless/db";
import { billReadySendsFor, toDecimalString } from "@flowless/shared-types";
import { z } from "zod";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { defineConsumer } from "../../kernel/events";
import { defineJob } from "../../kernel/jobs";
import { accountContacts } from "../accounts";
import { documentIssued } from "../billing";
import { readingTasks, selfReadPromptDue, snapshotFor } from "../metering";
import { invoiceTypeCodesById } from "../tariffs";
import { requestMessage, type RequestOutcome } from "./request";
import { triggersSetting } from "./settings";
import { BILL_TEMPLATE, READING_REMINDER_TEMPLATE } from "./templates";

/*
 * What Communications asks itself to send when other modules publish facts (N-01, N-06, N-07).
 * Billing and Metering know nothing of Communications: it consumes Billing's `billing.document_issued`
 * and Metering's `metering.self_read_prompt_due` (and reads Metering's published snapshot and tasks
 * for a route's reminders). Consumers run only while Communications is licensed (the kernel skips
 * them otherwise); each also checks that the module it reads from is licensed for the organization,
 * and a trigger switched off in `communications.triggers` does nothing. Every request goes through
 * `requestMessage`, so it is unique per subject and channel (an event delivered twice, a replay or a
 * re-run job sends once), never reaches a provider without a usable number or past an opt-out, and
 * is listed in the fallback queue with the reason otherwise. The reading-reminder fee is not built here.
 */

/** Phone and name for an account, or null contact when Accounts is not licensed or the account is unknown. */
async function contactFor(tx: Transaction, accountId: string) {
  if (!(await loadEntitlements(tx)).includes("accounts")) return null;
  return (await accountContacts(tx, [accountId])).get(accountId) ?? null;
}

/** N-01: a message per invoice and channel (SMS), purpose invoice, subject = the invoice id. Credit and debit notes send nothing. */
export const billReadyConsumer = defineConsumer({
  name: "communications.bill_ready",
  module: "communications",
  event: documentIssued,
  async handle(ctx, payload) {
    if (ctx.replay || payload.kind !== "invoice") return;
    const { tx, organizationId } = ctx;
    const billReady = (await readSetting(tx, triggersSetting)).value.billReady;
    if (!billReady.enabled) return;
    // Per invoice type (N-01): a type switched off sends nothing, and no exception either; a replay decides the same way.
    if (!(await billReadyRule(tx, organizationId, billReady.invoiceTypes, [payload.invoiceTypeId]))(payload.invoiceTypeId)) return;
    await requestBill(tx, organizationId, { accountId: payload.accountId, invoiceId: payload.documentId, number: payload.number, total: payload.total, currency: payload.currency, issuedOn: payload.issuedOn, dueOn: payload.dueOn });
  },
});

/**
 * N-01: the per-invoice-type rule for bill messages, for a batch of invoice type ids (one lookup). The code comes from
 * Tariffs' published read; without Tariffs (or for an id it does not know) the type is unknown and follows the master switch,
 * which the caller has already checked.
 */
export async function billReadyRule(tx: Transaction, organizationId: string, overrides: Record<string, boolean>, typeIds: readonly string[]): Promise<(typeId: string | null) => boolean> {
  const codes = (await loadEntitlements(tx)).includes("tariffs") ? await invoiceTypeCodesById(tx, organizationId, [...new Set(typeIds)]) : new Map<string, string>();
  return (typeId) => billReadySendsFor(overrides, typeId ? (codes.get(typeId) ?? null) : null);
}

/** The one way a bill message is asked for (the trigger and bill campaigns share it, so they share the key: subject invoice, ref = invoice id). */
export async function requestBill(
  tx: Transaction,
  organizationId: string,
  input: { accountId: string; invoiceId: string; number: string; total: string; currency: string; issuedOn: string; dueOn: string | null; campaignId?: string | null },
): Promise<RequestOutcome> {
  const contact = await contactFor(tx, input.accountId);
  return requestMessage(tx, organizationId, {
    subjectType: "invoice",
    subjectRef: input.invoiceId,
    campaignId: input.campaignId ?? null,
    channel: "sms",
    to: { phone: contact?.phone ?? null },
    template: BILL_TEMPLATE,
    topic: "billing.invoice_issued",
    purpose: "invoice",
    accountId: input.accountId,
    data: {
      name: contact?.customerName ?? "",
      accountNumber: contact?.number ?? "",
      invoiceNumber: input.number,
      amount: toDecimalString({ amountMinor: BigInt(input.total), currency: input.currency }),
      currency: input.currency,
      // An invoice with no due date is due when issued.
      dueDate: input.dueOn ?? input.issuedOn,
    },
  });
}

export const reminderSubjectRef = (servicePointId: string, cycleDate: string | null) => `${servicePointId}:${cycleDate ?? "prompt"}`;

export async function remind(tx: Transaction, organizationId: string, input: { accountId: string; servicePointId: string; cycleDate: string | null; campaignId?: string | null }): Promise<RequestOutcome> {
  const contact = await contactFor(tx, input.accountId);
  return requestMessage(tx, organizationId, {
    subjectType: "reading_reminder",
    subjectRef: reminderSubjectRef(input.servicePointId, input.cycleDate),
    campaignId: input.campaignId ?? null,
    channel: "sms",
    to: { phone: contact?.phone ?? null },
    template: READING_REMINDER_TEMPLATE,
    topic: "metering.reading_reminder",
    purpose: "reading_request",
    accountId: input.accountId,
    data: { name: contact?.customerName ?? "", accountNumber: contact?.number ?? "" },
  });
}

/** N-06: Metering says a customer should be asked for a self-reading (after consecutive missed visits). */
export const selfReadPromptConsumer = defineConsumer({
  name: "communications.self_read_reminder",
  module: "communications",
  event: selfReadPromptDue,
  async handle(ctx, payload) {
    if (ctx.replay || !payload.accountId) return;
    if (!(await readSetting(ctx.tx, triggersSetting)).value.readingReminder.enabled) return;
    await remind(ctx.tx, ctx.organizationId, { accountId: payload.accountId, servicePointId: payload.servicePointId, cycleDate: payload.cycleDate });
  },
});

export const readingRemindersInput = z.object({ routeId: z.uuid(), cycleDate: z.iso.date() });

/**
 * N-06: reminders for a route's cycle. Reads Metering's snapshot for the route and date and its derived
 * reading tasks, and asks for one message per account still `to_read`. Safe to run again: accounts
 * already messaged are skipped by the message key. Does nothing without Metering or a snapshot.
 */
export const readingRemindersJob = defineJob({
  type: "communications.reading_reminders",
  module: "communications",
  label: "Reading reminders for a route",
  schema: readingRemindersInput,
  async run(ctx, input) {
    return ctx.withTenant(async (tx) => {
      const summary = { requested: 0, existing: 0, listed: 0, skipped: "" };
      if (!(await loadEntitlements(tx)).includes("metering")) return { ...summary, skipped: "Metering is not licensed" };
      if (!(await readSetting(tx, triggersSetting)).value.readingReminder.enabled) return { ...summary, skipped: "Reading reminders are switched off" };
      const snapshot = await snapshotFor(tx, input.routeId, input.cycleDate);
      if (!snapshot) return { ...summary, skipped: "No eligibility snapshot for that route and date" };
      const seen = new Set<string>();
      for (const task of await readingTasks(tx, snapshot)) {
        if (task.state !== "to_read" || seen.has(task.servicePointId)) continue;
        seen.add(task.servicePointId);
        const outcome = await remind(tx, ctx.organizationId, { accountId: task.accountId, servicePointId: task.servicePointId, cycleDate: input.cycleDate });
        if (outcome.kind === "queued") summary.requested += 1;
        else if (outcome.kind === "exists") summary.existing += 1;
        else summary.listed += 1;
      }
      return summary;
    });
  },
});
