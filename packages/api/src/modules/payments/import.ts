import { organizationSettings } from "@flowless/db";
import { paymentEvent } from "@flowless/db/schema/payments";
import { PAYMENT_CHANNELS, type PaymentChannel } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { like } from "drizzle-orm";
import type { ActionEnv } from "../../kernel/action-env";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { defineImportLoader, type CommitResult, type EntityLoader } from "../../kernel/import-loader-registry";
import { RowReader } from "../../kernel/import-values";
import { assertInLegacyWindow, postPayment } from "../billing";
import { originalByReference } from "./aliases";
import { reversePaymentEvent } from "./reverse";
import { eventById, latestTransition, lockPayment, moveTo } from "./store";

/*
 * Payment history import (Q-03 to Q-07, P-02, P-04). Not the live ingest path: no suspense queue, receipt, SMS,
 * account activation check or application payment is touched. Each payment is the same immutable raw event the live path
 * writes (marked `payload.import`), walked through received, matched and allocated with the import audit source, and
 * posted through Billing's `postPayment` with its original date, source `migration` and the usual allocation policy
 * (oldest invoice first, then arrears, then credit). Idempotent on the legacy id (the pipeline) and on the transaction
 * code: a code that already exists as a payment is adopted, never posted twice (a different amount or account is an error).
 * Rollback reverses the payments this batch posted (mirror ledger entries and allocations), never deletes.
 */

const message = (error: unknown) => (error instanceof TRPCError ? error.message : error instanceof Error ? error.message : String(error));
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

/** Legacy words for the channel; Flowless channel names are accepted as they are. */
export const LEGACY_CHANNEL_WORDS: Readonly<Record<PaymentChannel, readonly string[]>> = {
  mpesa_c2b: ["mpesa", "m_pesa", "mpesa_c2b", "paybill"],
  mpesa_stk: ["mpesa_stk", "stk", "stk_push"],
  bank: ["bank", "bank_transfer", "eft", "rtgs", "deposit_slip"],
  card: ["card", "visa", "mastercard"],
  cash: ["cash", "counter"],
  cheque: ["cheque", "check"],
  bulk: ["bulk"],
};
const channelOf = (raw: string): PaymentChannel | null => {
  const word = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return PAYMENT_CHANNELS.find((c) => c === word || LEGACY_CHANNEL_WORDS[c].includes(word)) ?? null;
};
const acceptedChannels = PAYMENT_CHANNELS.map((c) => `${LEGACY_CHANNEL_WORDS[c].join("/")} = ${c}`).join("; ");

interface PaymentMapped {
  account_legacy_id: string;
  channel: PaymentChannel;
  reference: string;
  paid_at: string;
  amount: string;
}

const MARK = "import";

export const paymentHistoryLoader = defineImportLoader({
  entity: "payment_history",
  module: "payments",
  columns: [
    { key: "account_legacy_id", label: "Account legacy ID", required: true, example: "A1" },
    { key: "channel", label: "Channel", required: true, description: `${acceptedChannels}.`, example: "mpesa" },
    { key: "reference", label: "Transaction code", required: true, description: "The legacy receipt or provider code. A code already in Flowless is adopted, not posted again.", example: "QWE123ABC" },
    { key: "paid_at", label: "Paid on", required: true, description: "Original date; between the opening date and the cutover date of the account's opening balance.", example: "2024-02-10" },
    { key: "amount", label: "Amount", required: false, description: "Major units, positive. Give this or amount_minor.", example: "1250.50" },
    { key: "amount_minor", label: "Amount (minor units)", required: false, example: "125050" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const account = r.text("account_legacy_id", { required: true });
    const channelRaw = r.text("channel", { required: true });
    const channel = channelRaw ? channelOf(channelRaw) : null;
    if (channelRaw && !channel) r.fail("channel", `channel "${channelRaw}" is not known; use ${acceptedChannels}`);
    const reference = r.text("reference", { required: true, max: 200 });
    const paidAt = r.date("paid_at", { required: true });
    const amount = r.signedAmount("amount", { required: true });
    if (amount !== null && amount <= 0n) r.fail("amount", "A payment amount must be positive (a reversed payment is an adjustment)");
    if (paidAt && paidAt > tomorrow()) r.fail("paid_at", "paid_at is in the future");
    if (account && !(await ctx.exists("accounts", account))) r.fail("account_legacy_id", `Account "${account}" is not in this batch and was not imported before`);
    return r.done({ account_legacy_id: account, channel, reference, paid_at: paidAt, amount: amount?.toString() ?? null });
  },
  async commit(tx, rows, ctx) {
    const out: CommitResult[] = [];
    if (!(await loadEntitlements(tx)).includes("billing")) return rows.map((r) => ({ legacyId: r.legacyId, error: "Billing is not licensed, so payments cannot be posted" }));
    for (const row of rows) {
      const m = row.mapped as unknown as PaymentMapped;
      try {
        const id = await tx.transaction(async (nested) => {
          const accountId = await ctx.resolve("accounts", m.account_legacy_id);
          if (!accountId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Account "${m.account_legacy_id}" has not been created` });
          const env: ActionEnv = { ...ctx.env, tx: nested };
          await lockPayment(nested, `${ctx.organizationId}:${m.channel}:${m.reference}`);
          const amount = BigInt(m.amount);
          const earlier = await originalByReference(nested, m.reference);
          // A payment this import posted and a rollback reversed keeps its code (events are immutable), so importing it
          // again records a new event under a numbered reference; any other reversed payment with the code is a conflict.
          let reference = m.reference;
          let adopt = earlier;
          if (earlier) {
            const state = (await latestTransition(nested, earlier.id))?.toState;
            if (state === "reversed") {
              const ours = (earlier.payload as { import?: unknown } | null)?.import;
              if (!ours) throw new TRPCError({ code: "CONFLICT", message: `Transaction code ${m.reference} exists as a payment that was reversed, so it cannot be imported again` });
              const reused = await nested.select({ id: paymentEvent.id }).from(paymentEvent).where(like(paymentEvent.providerReference, `${m.reference}#r%`));
              reference = `${m.reference}#r${reused.length + 1}`;
              adopt = undefined;
            }
          }
          if (adopt) {
            const earlier = adopt;
            const last = await latestTransition(nested, earlier.id);
            if (earlier.amount !== amount || (last?.accountId && last.accountId !== accountId)) {
              throw new TRPCError({ code: "CONFLICT", message: `Transaction code ${m.reference} already exists as a different payment (amount ${earlier.amount}${last?.accountId && last.accountId !== accountId ? ", another account" : ""})` });
            }
            return earlier.id;
          }
          await assertInLegacyWindow(nested, accountId, m.account_legacy_id, m.paid_at, `Payment ${m.reference}`);
          const occurredAt = new Date(Math.min(new Date(`${m.paid_at}T12:00:00Z`).getTime(), Date.now()));
          const [settings] = await nested.select({ currency: organizationSettings.currency }).from(organizationSettings);
          const currency = settings!.currency;
          const [event] = await nested
            .insert(paymentEvent)
            .values({ organizationId: ctx.organizationId, channel: m.channel, providerReference: reference, amount, currency, accountReference: null, payload: { [MARK]: { batchId: ctx.batchId, legacyId: row.legacyId, paidOn: m.paid_at, code: m.reference } }, occurredAt })
            .returning();
          await moveTo(env, event!, "received", { reason: "Imported from the legacy system" });
          await moveTo(env, event!, "matched", { accountId, reason: "Account from the import file" });
          const posted = await postPayment(nested, ctx.organizationId, { accountId, amount, currency, paymentEventId: event!.id, receivedOn: m.paid_at, reference, channel: m.channel, actorUserId: ctx.actorUserId, source: "migration" });
          await moveTo(env, event!, "allocated", { transactionId: posted.transactionId, reason: "Posted to the ledger by the import", detail: { allocations: posted.allocations.map((a) => ({ kind: a.kind, documentId: a.documentId, amount: a.amount.toString() })), import: true } });
          return event!.id;
        });
        out.push({ legacyId: row.legacyId, flowlessId: id });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    const blocked: { legacyId: string; reason: string }[] = [];
    for (const item of items) {
      const event = await eventById(tx, item.flowlessId);
      if (!event) continue;
      const mark = (event.payload as { import?: { batchId?: string } } | null)?.import;
      // A payment that already existed (adopted by transaction code) is not this batch's to undo.
      if (mark?.batchId !== ctx.batchId) continue;
      const last = await latestTransition(tx, event.id);
      if (last?.toState === "reversed") continue;
      if (last?.toState !== "allocated") {
        blocked.push({ legacyId: item.legacyId, reason: `the payment is ${last?.toState ?? "unknown"}, not allocated, so it was handled after the import` });
        continue;
      }
      try {
        await tx.transaction((nested) => reversePaymentEvent({ ...ctx.env, tx: nested }, { paymentEventId: event.id, reason: "Import rolled back" }));
      } catch (error) {
        blocked.push({ legacyId: item.legacyId, reason: message(error) });
      }
    }
    return { blocked };
  },
}) satisfies EntityLoader;

export const paymentsImportLoaders = [paymentHistoryLoader] as const;
