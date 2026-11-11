import { FALLBACK_ROUTES, SMS_PROVIDERS } from "@flowless/shared-types";
import { z } from "zod";
import { procedureEnv } from "../../kernel/action-env";
import { listCredentials, rotateCallbackSecret, setCredentials, setEnabled } from "./credentials";
import { router } from "../../trpc";
import { communicationsProcedures as p } from "./procedures";
import { enqueueJob } from "../../kernel/jobs";
import { readingRemindersInput, readingRemindersJob } from "./triggers";
import { campaignInput, campaignListInput, campaignView, campaignViewInput, cancelCampaign, createCampaign, listCampaigns, requestRun } from "./campaigns";
import { ledgerInput, listLedger, reconcileWallet, topUp, topUpInput } from "./wallet";
import { getMessage, listMessages, listMessagesInput, walletBalance } from "./service";
import { CATALOG, listTemplates, previewTemplate, saveTemplate, saveTemplateInput, seedDefaultTemplates, templateVersions } from "./templates";
import { addOptOut, fallbackListInput, liftOptOut, listFallbackEntries, listOptOuts, normalizeAddress, optOutInput, optOutListInput, printList, resendBill, resolveFallback, resolveFallbackInput, retryMessage } from "./worklists";

/**
 * The Communications router (N-01, N-04, N-05), mounted at `communications`. C1 has the read
 * side only; sending, campaigns and top-ups arrive with the delivery pipeline.
 */
const provider = z.enum(SMS_PROVIDERS);
const reason = z.string().trim().max(500).default("");

export const communicationsRouter = router({
  /** N-02: per-organization SMS provider credentials. Masks only; the callback token is returned once, when created or rotated. */
  providers: router({
    list: p.configure.query(({ ctx }) => listCredentials(ctx.tx)),
    set: p.configure
      .input(z.object({ provider, credentials: z.unknown(), expectedVersion: z.number().int().min(0), reason }))
      .mutation(({ ctx, input }) => setCredentials(procedureEnv(ctx), input.provider, input.credentials, input.reason, input.expectedVersion)),
    setEnabled: p.configure.input(z.object({ provider, enabled: z.boolean(), reason })).mutation(({ ctx, input }) => setEnabled(procedureEnv(ctx), input.provider, input.enabled, input.reason)),
    rotateCallbackSecret: p.configure.input(z.object({ provider, reason })).mutation(({ ctx, input }) => rotateCallbackSecret(procedureEnv(ctx), input.provider, input.reason)),
  }),
  messages: router({
    /** N-01, N-03: another attempt at a failed message (same message, no duplicate). */
    retry: p.send.input(z.object({ messageId: z.uuid() })).mutation(({ ctx, input }) => retryMessage(procedureEnv(ctx), input.messageId)),
    /** N-01: sends a bill message again at the customer's request. */
    resend: p.send.input(z.object({ messageId: z.uuid(), phone: z.string().trim().max(30).optional() })).mutation(({ ctx, input }) => resendBill(procedureEnv(ctx), input)),
    /** N-01: one message with its body and provider receipts. */
    get: p.read.input(z.object({ messageId: z.uuid() })).query(({ ctx, input }) => getMessage(ctx.tx, input.messageId)),
    list: p.read.input(listMessagesInput.optional()).query(({ ctx, input }) => listMessages(ctx.tx, input ?? listMessagesInput.parse({}))),
  }),
  wallet: router({
    balance: p.read.query(({ ctx }) => walletBalance(ctx.tx)),
    /** N-05: the append-only ledger, newest first. */
    ledger: p.read.input(ledgerInput.optional()).query(({ ctx, input }) => listLedger(ctx.tx, input ?? ledgerInput.parse({}))),
    /** N-05: adds money to the wallet; the same reference twice changes nothing. */
    topUp: p.configure.input(topUpInput).mutation(({ ctx, input }) => topUp(procedureEnv(ctx), input)),
    /** N-05: compares the ledger with the provider's reported cost (and balance, where it can be asked); a variance is an exception. */
    reconcile: p.configure.mutation(({ ctx }) => reconcileWallet(procedureEnv(ctx))),
  }),
  campaigns: router({
    list: p.read.input(campaignListInput.optional()).query(({ ctx, input }) => listCampaigns(ctx.tx, input ?? campaignListInput.parse({}))),
    /** N-03: counts and every expected account without a message on its way, each with its reason. */
    get: p.read.input(campaignViewInput).query(({ ctx, input }) => campaignView(ctx.tx, input)),
    /** N-03: prepares a campaign and fixes its expected set from Billing's or Metering's published reads. */
    create: p.send.input(campaignInput).mutation(({ ctx, input }) => createCampaign(procedureEnv(ctx), input)),
    /** N-03: queues a run (a worker job); running again sends nothing twice. */
    run: p.send.input(z.object({ campaignId: z.uuid() })).mutation(({ ctx, input }) => requestRun(procedureEnv(ctx), input.campaignId)),
    cancel: p.send.input(z.object({ campaignId: z.uuid() })).mutation(({ ctx, input }) => cancelCampaign(procedureEnv(ctx), input.campaignId)),
  }),
  fallback: router({
    /** N-04: entries by route (portal, email, print, technician) and state. */
    list: p.read.input(fallbackListInput.optional()).query(({ ctx, input }) => listFallbackEntries(ctx.tx, input ?? fallbackListInput.parse({}))),
    /** N-04: marks entries done once the notice was handled another way. */
    resolve: p.send.input(resolveFallbackInput).mutation(({ ctx, input }) => resolveFallback(procedureEnv(ctx), input)),
    /** N-04: the open entries of a route as a printable list and CSV. */
    printList: p.send.input(z.object({ route: z.enum(FALLBACK_ROUTES).default("print"), limit: z.number().int().min(1).max(2000).default(500) }).optional()).query(({ ctx, input }) => printList(ctx.tx, { route: input?.route ?? "print", limit: input?.limit ?? 500 })),
  }),
  optOuts: router({
    list: p.read.input(optOutListInput.optional()).query(({ ctx, input }) => listOptOuts(ctx.tx, input ?? optOutListInput.parse({}))),
    add: p.send.input(optOutInput).mutation(async ({ ctx, input }) => addOptOut(procedureEnv(ctx), { channel: input.channel, address: await normalizeAddress(ctx.tx, input.channel, input.address), reason: input.reason, source: "staff" })),
    lift: p.send.input(optOutInput.pick({ channel: true, address: true })).mutation(async ({ ctx, input }) => liftOptOut(procedureEnv(ctx), { channel: input.channel, address: await normalizeAddress(ctx.tx, input.channel, input.address), source: "staff" })),
  }),
  templates: router({
    /** N-07: the templates the platform sends, with their placeholders. */
    catalog: p.read.query(() => CATALOG),
    list: p.read.query(({ ctx }) => listTemplates(ctx.tx)),
    versions: p.read.input(z.object({ templateId: z.uuid() })).query(({ ctx, input }) => templateVersions(ctx.tx, input.templateId)),
    preview: p.read.input(z.object({ key: z.string().trim().min(1).max(100), body: z.string().max(1000), data: z.record(z.string(), z.unknown()).optional() })).query(({ input }) => previewTemplate(input.key, input.body, input.data)),
    save: p.configure.input(saveTemplateInput).mutation(({ ctx, input }) => saveTemplate(procedureEnv(ctx), input)),
    seedDefaults: p.configure.mutation(async ({ ctx }) => ({ created: await seedDefaultTemplates(procedureEnv(ctx)) })),
  }),
  reminders: router({
    /** N-06: asks for reading reminders for a route's cycle (a job; Metering's snapshot decides who is due). */
    requestForRoute: p.send.input(readingRemindersInput).mutation(async ({ ctx, input }) => {
      await enqueueJob(ctx.tx, ctx.organizationId, readingRemindersJob, input, { idempotencyKey: `communications.reading_reminders:${input.routeId}:${input.cycleDate}`, createdByUserId: ctx.session.user.id });
      await ctx.audit({ action: "communications.reminders_requested", subjectType: "route", subjectId: input.routeId, after: input });
      return { queued: true };
    }),
  }),
});
