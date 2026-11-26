// Communications (U-600 to U-607): the fake SMS provider, templates, wallet, one held message, an opt-out and
// the October bill messages of one route, reported delivered except one. Nothing leaves the machine: BWP has no
// provider other than the fake one.
import { notify, receiveSmsCallback } from "@flowless/api";
import { withTenant } from "@flowless/db";
import { fromMinor } from "../balances";
import { CAMPAIGN_ROUTE } from "../scenarios-plan";
import { settle, settleUntil, type Uat } from "./shared";

export const CAMPAIGN_NAME = `October bill messages, route ${CAMPAIGN_ROUTE}`;
const TOPUP_REFERENCE = "BWP-UAT-TOPUP-001";
/** KES 2,000 against an alert under KES 2,500: the low-balance alert is open and a month's messages still go out. */
const TOPUP = 200_000n;
const THRESHOLD = 250_000;
const HELD_KEY = "bwp-uat:held";
const FAILURE = "Handset unreachable (UAT data)";

export async function seedMessaging(uat: Uat): Promise<void> {
  const { ctx, picks, sheet } = uat;
  const { api } = ctx;
  if (!process.env.COMMUNICATIONS_CREDENTIALS_KEY) throw new Error("BWP UAT data needs COMMUNICATIONS_CREDENTIALS_KEY (see .env.example)");

  const providers = await api.communications.providers.list();
  const real = providers.filter((p) => p.provider !== "fake" && p.configured && p.enabled);
  if (real.length) throw new Error(`BWP UAT data: refusing to send, a real SMS provider is enabled (${real.map((p) => p.provider).join(", ")})`);

  if (!(await api.communications.templates.list()).length) await api.communications.templates.seedDefaults();
  const wallet = (await api.config.list()).find((s) => s.key === "communications.wallet")!;
  if ((wallet.value as { lowBalanceThreshold?: number }).lowBalanceThreshold === 0) {
    await api.config.set({ key: "communications.wallet", value: { lowBalanceThreshold: THRESHOLD, currency: "KES", varianceTolerance: 0 }, expectedVersion: wallet.latestVersion, reason: "UAT: alert under KES 2,500" });
  }
  // The callback token is shown only when made, and is kept in memory.
  let token: string | null = null;
  if (!providers.find((p) => p.provider === "fake")?.configured) {
    token = (await api.communications.providers.set({ provider: "fake", expectedVersion: 0, reason: "UAT: the fake provider records messages and sends nothing", credentials: { unitCost: 80, currency: "KES" } })).callbackToken;
  }

  await api.communications.wallet.topUp({ amount: TOPUP, currency: "KES", reference: TOPUP_REFERENCE, note: "UAT: opening top-up" });

  const optedOut = await uat.account(picks.messaging.optedOut);
  if (optedOut.phone && !(await api.communications.optOuts.list({ limit: 500 })).some((o) => o.address === optedOut.phone)) {
    await (await ctx.as("gathoni")).communications.optOuts.add({ channel: "sms", address: optedOut.phone, reason: "Asked at the office not to be messaged" });
  }

  const routeId = await uat.routeId(CAMPAIGN_ROUTE);
  let campaign = (await api.communications.campaigns.list({ limit: 100 })).find((c) => c.name === CAMPAIGN_NAME);
  if (!campaign) {
    const cycle = (await api.billing.cycles.list({ period: "2026-10", limit: 200 })).find((c) => c.routeId === routeId);
    if (!cycle) throw new Error(`BWP UAT data: no October cycle for route ${CAMPAIGN_ROUTE}`);
    await (await ctx.as("gathoni")).communications.campaigns.create({ kind: "bill_ready", name: CAMPAIGN_NAME, cycleId: cycle.id });
    campaign = (await api.communications.campaigns.list({ limit: 100 })).find((c) => c.name === CAMPAIGN_NAME)!;
  }
  const campaignId = campaign.id;
  const view = () => api.communications.campaigns.get({ campaignId });
  if ((await view()).counts.generated === 0) {
    await (await ctx.as("gathoni")).communications.campaigns.run({ campaignId });
    await settleUntil(ctx, "the bill messages", async () => {
      const { counts } = await view();
      return counts.generated > 0 && counts.queued === 0;
    });
  }

  const failed = await uat.account(picks.messaging.failed);
  await reportDeliveries(uat, token, failed.id);

  const { counts } = await view();
  const balance = (await api.communications.wallet.balance()).map((w) => `${w.currency} ${fromMinor(w.balance)}`).join(", ");
  sheet.add("U-600", "wairimu", `Delivered: campaign "${CAMPAIGN_NAME}" (${counts.delivered} delivered). Failed with a reason: account ${failed.number}`);
  sheet.add("U-601", "wairimu", `The failed message of account ${failed.number}`);
  sheet.add("U-603", "gathoni", "Templates: the default English and Swahili templates");
  sheet.add("U-604", "gathoni", `Campaign "${CAMPAIGN_NAME}": expected ${counts.expected}, generated ${counts.generated}, delivered ${counts.delivered}, failed ${counts.failed}`);
  sheet.add("U-605", "gathoni", `Already opted out: account ${optedOut.number} (phone ${optedOut.phone}); add another and lift it`);
  sheet.add("U-606", "gathoni", `Wallet ${balance}; top-up ${TOPUP_REFERENCE}; alert under KES ${THRESHOLD / 100} is open`);
  sheet.add("U-607", "mumbi@bwp.test", "Only the fake provider is configured; no real message can leave");
}

/**
 * The fake provider's delivery reports for every message waiting for one: delivered, except the account named.
 * Without a report a message is failed after three days, which would flood the exception queue.
 */
export async function reportDeliveries(uat: Uat, known: string | null = null, failAccountId: string | null = null): Promise<void> {
  const { ctx } = uat;
  const waiting = async () => (await ctx.api.communications.messages.list({ statuses: ["submitted"], limit: 200 })).filter((m) => m.provider === "fake");
  let token = known;
  for (let pending = await waiting(); pending.length; pending = await waiting()) {
    token ??= (await ctx.api.communications.providers.rotateCallbackSecret({ provider: "fake", reason: "UAT: needed a callback token for delivery reports" })).callbackToken;
    for (const m of pending) {
      const fail = failAccountId !== null && m.accountId === failAccountId;
      const answered = await receiveSmsCallback(ctx.db, { provider: "fake", token: token!, kind: "delivery", rawBody: JSON.stringify({ id: m.providerReference, status: fail ? "failed" : "delivered", reason: fail ? FAILURE : "" }), headers: {} });
      if (answered.status !== 200) throw new Error(`BWP UAT data: a delivery report was refused (${answered.status})`);
    }
    const sent = new Set(pending.map((m) => m.id));
    await settleUntil(ctx, "the delivery reports", async () => (await waiting()).every((m) => !sent.has(m.id)));
  }
}

/**
 * U-600: one message that stays queued. It is asked for while the provider is switched off, so it is held with
 * an exception. Must be the last thing step 6 does: any later job run would send it.
 */
export async function holdOneMessage(uat: Uat): Promise<void> {
  const { ctx, picks, sheet } = uat;
  const account = await uat.account(picks.payments.receiptSms);
  if (!(await ctx.api.communications.messages.list({ limit: 200 })).some((m) => m.subjectRef === HELD_KEY)) {
    const switchProvider = (enabled: boolean) => ctx.api.communications.providers.setEnabled({ provider: "fake", enabled, reason: "UAT: holding one message in the queue" });
    await switchProvider(false);
    await withTenant(ctx.db, ctx.organizationId, (tx) =>
      notify(tx, ctx.organizationId, {
        to: { phone: account.phone! },
        channels: ["sms"],
        topic: "payments.receipt_issued",
        title: "Payment receipt",
        template: "payments.receipt",
        data: { number: "UAT-HELD", amount: "100.00", currency: "KES", reference: "UATHELD001" },
        dedupeKey: HELD_KEY,
      }),
    );
    await settle(ctx);
    await switchProvider(true);
  }
  sheet.add("U-600", "wairimu", `Held (queued because the provider was off; a running worker sends it): the receipt message to account ${account.number}`);
}
