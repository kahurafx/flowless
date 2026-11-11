// Dev data for Communications (Phase 7), for MAJISAFI. Written through the real API as the owner, like the
// rest of the seed: the fake SMS provider, the default templates, wallet thresholds and a top-up, a few
// messages in different states (delivered, failed, held), a fallback entry for a placeholder number, an
// opt-out, and one campaign whose expected accounts have no message yet. Messages come from the kernel's
// `notify` (what Payments and Billing use), then the outbox and the job runner, as the worker would; the
// provider's delivery reports go through the callback intake. Every step looks before it writes, so a
// re-run changes nothing. The callback token is used in memory and never printed. The fake provider sends
// nothing anywhere.
import { createCaller, jobs, notify, receiveSmsCallback, runJobs } from "@flowless/api";
import { withTenant, type Database } from "@flowless/db";

type Api = ReturnType<typeof createCaller>;

export interface CommunicationsSeedContext {
  /** The owner. */
  api: Api;
  organizationId: string;
  /** The runtime connection: callbacks arrive on it and the job runner works it, as the worker does. */
  db: Database;
  /** Delivers outbox events as the worker would. */
  drain: () => Promise<unknown>;
  /** The route the demonstration campaign is for (the first route code with accounts). */
  routeId: string | null;
}

export interface CommunicationsSeedOutcome {
  /** Communications is not licensed for the organization: nothing was done. */
  unlicensed: boolean;
  /** No COMMUNICATIONS_CREDENTIALS_KEY: the provider and everything that needs it was skipped. */
  skippedProvider: boolean;
  messages: number;
  fallback: number;
  campaigns: number;
}

/** Fixed ids make the demonstration meters idempotent: the same id replays. */
const METER_IDS = ["5eed0c00-0000-4000-8000-000000000001", "5eed0c00-0000-4000-8000-000000000002", "5eed0c00-0000-4000-8000-000000000003"] as const;
const WALLET_REFERENCE = "SEED-TOPUP-001";
const key = (name: string) => `seed-comms-${name}`;
const nairobiToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });

/** The month before today, "YYYY-MM". */
function previousPeriod(today: string) {
  const [y, m] = today.split("-").map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

async function settle(cx: CommunicationsSeedContext) {
  for (let i = 0; i < 20; i += 1) {
    await cx.drain();
    const result = await runJobs(cx.db, jobs, { batch: 20 });
    if (result.claimed === 0) break;
  }
  await cx.drain();
}

export async function seedCommunicationsData(cx: CommunicationsSeedContext): Promise<CommunicationsSeedOutcome> {
  const { api } = cx;
  const outcome: CommunicationsSeedOutcome = { unlicensed: false, skippedProvider: false, messages: 0, fallback: 0, campaigns: 0 };

  // Communications may not be licensed (a deployment without it): every other module carries on, and so does this seed.
  if (!(await api.entitlements.list()).includes("communications")) {
    outcome.unlicensed = true;
    return outcome;
  }
  const { currency } = await api.organization.settings();

  /* ---------- templates (en and sw) and settings ---------- */
  await api.communications.templates.seedDefaults();

  const wallet = (await api.config.list()).find((s) => s.key === "communications.wallet");
  const walletValue = wallet?.value as { lowBalanceThreshold?: number; currency?: string; varianceTolerance?: number } | undefined;
  if (wallet && (walletValue?.lowBalanceThreshold ?? 0) === 0) {
    await api.config.set({ key: "communications.wallet", value: { lowBalanceThreshold: 20_000, currency, varianceTolerance: 0 }, expectedVersion: wallet.latestVersion, reason: "Dev seed: alert under 200.00" });
  }

  /* ---------- the fake SMS provider (needs the credentials key) ---------- */
  if (!process.env.COMMUNICATIONS_CREDENTIALS_KEY) {
    outcome.skippedProvider = true;
    console.warn("Communications seed: COMMUNICATIONS_CREDENTIALS_KEY is not set, so the SMS provider, the wallet and the messages were skipped");
    return finish(cx, outcome);
  }

  const existing = async () => await api.communications.messages.list({ limit: 200 });
  const has = async (name: string) => (await existing()).some((m) => m.subjectRef === key(name));
  const missing = [];
  for (const name of ["held", "delivered", "failed"]) if (!(await has(name))) missing.push(name);

  const [fake] = (await api.communications.providers.list()).filter((p) => p.provider === "fake");
  let token: string | null = null;
  if (!fake?.configured) {
    const saved = await api.communications.providers.set({ provider: "fake", expectedVersion: 0, reason: "Dev seed: the fake SMS provider records messages and sends nothing", credentials: { unitCost: 80, currency } });
    token = saved.callbackToken;
  } else {
    if (!fake.enabled) await api.communications.providers.setEnabled({ provider: "fake", enabled: true, reason: "Dev seed" });
    // Provider from an earlier run but reports still to deliver: a fresh secret is the only way to learn a token (dev only).
    if (missing.includes("delivered") || missing.includes("failed")) token = (await api.communications.providers.rotateCallbackSecret({ provider: "fake", reason: "Dev seed: needed a callback token" })).callbackToken;
  }

  const send = (name: string, phone: string, data: Record<string, unknown>, template = "payments.receipt") =>
    withTenant(cx.db, cx.organizationId, (tx) =>
      notify(tx, cx.organizationId, { to: { phone }, channels: ["sms"], topic: "payments.receipt_issued", title: "Dev seed message", template, data, dedupeKey: key(name) }),
    );

  // Held: asked for while the wallet is empty, so it waits in the queue (and raises the visible wallet-hold exception).
  if (missing.includes("held")) {
    await send("held", "254700000203", { number: "RCT-SEED-3", amount: "300.00", currency, reference: "SEEDHELD01" });
    await settle(cx);
  }

  // Top-up (the same reference changes nothing), then two messages that go out.
  await api.communications.wallet.topUp({ amount: 100_000n, currency, reference: WALLET_REFERENCE, note: "Dev seed: first top-up" });
  if (missing.includes("delivered")) await send("delivered", "254700000201", { number: "RCT-SEED-1", amount: "1250.00", currency, reference: "SEEDDELIV01" });
  if (missing.includes("failed")) await send("failed", "254700000202", { number: "RCT-SEED-2", amount: "800.00", currency, reference: "SEEDFAIL01" });
  await settle(cx);

  // The provider's delivery reports, through the callback intake and the job runner.
  if (token) {
    const messages = await existing();
    for (const [name, status, reason] of [["delivered", "delivered", ""], ["failed", "failed", "Dev seed: handset unreachable"]] as const) {
      const m = messages.find((x) => x.subjectRef === key(name));
      if (!m?.providerReference || m.status !== "submitted") continue;
      const answered = await receiveSmsCallback(cx.db, { provider: "fake", token, kind: "delivery", rawBody: JSON.stringify({ id: m.providerReference, status, reason }), headers: {} });
      if (answered.status !== 200) throw new Error(`The seed's delivery report for ${name} was refused (${answered.status})`);
    }
    await settle(cx);
  }

  /* ---------- a fallback entry: a placeholder number is never sent to ---------- */
  if (!(await has("placeholder"))) {
    await send("placeholder", "0000000000", { number: "RCT-SEED-4", amount: "150.00", currency, reference: "SEEDPLACE01" });
    await settle(cx);
  }

  /* ---------- an opt-out ---------- */
  await api.communications.optOuts.add({ channel: "sms", address: "254700000299", reason: "Dev seed: asked by phone not to be messaged" });

  return finish(cx, outcome);
}

/**
 * The accounts seed creates no meters, so no account would be expected in a billing cycle and a campaign would be empty.
 * Three meters on connected accounts of the route make them eligible (Metering's own rule). Skipped without Metering.
 */
async function ensureMeters(cx: CommunicationsSeedContext, licensed: readonly string[]) {
  const { api } = cx;
  if (!licensed.includes("metering") || !cx.routeId) return;
  const installed = new Set((await api.metering.installations.list({ limit: 200 })).map((i) => i.meterId));
  if (METER_IDS.every((id) => installed.has(id))) return;
  const points: string[] = [];
  for (const account of (await api.accounts.list({ limit: 200 })).filter((a) => a.commercialStatus === "ACTIVE").sort((a, b) => a.number.localeCompare(b.number))) {
    for (const sp of await api.accounts.servicePoints.list({ accountId: account.id })) if (sp.routeId === cx.routeId && sp.connectionStatus === "CONNECTED") points.push(sp.id);
    if (points.length >= METER_IDS.length) break;
  }
  for (const [i, id] of METER_IDS.entries()) {
    const servicePointId = points[i];
    if (!servicePointId || installed.has(id)) continue;
    await api.metering.meters.register({ id, serial: `MS-SEED-00${i + 1}`, model: "Dev seed meter", dialDigits: 5 });
    await api.metering.installations.install({ meterId: id, servicePointId, installedAt: new Date(Date.now() - 40 * 86_400_000), initialReading: { value: 0 } });
  }
}

/** The campaign (needs a billing cycle; skipped without Billing) and the counts. */
async function finish(cx: CommunicationsSeedContext, outcome: CommunicationsSeedOutcome): Promise<CommunicationsSeedOutcome> {
  const { api } = cx;
  const name = "Dev seed: bill messages, Route 7";
  const licensed = await api.entitlements.list();
  if (cx.routeId && licensed.includes("billing") && !(await api.communications.campaigns.list({ limit: 100 })).some((c) => c.name === name)) {
    try {
      await ensureMeters(cx, licensed);
      // Opening the cycle takes its eligibility snapshot; no invoices exist yet, so every expected account is listed without a message, with its reason.
      const cycle = await api.billing.cycles.open({ routeId: cx.routeId, period: previousPeriod(nairobiToday()) });
      await api.communications.campaigns.create({ kind: "bill_ready", name, cycleId: cycle.cycle.id });
    } catch (error) {
      console.warn("Communications seed: the demonstration campaign was skipped (%s)", error instanceof Error ? error.message : String(error));
    }
  }
  outcome.messages = (await api.communications.messages.list({ limit: 200 })).length;
  outcome.fallback = (await api.communications.fallback.list({ state: "open", limit: 500 })).length;
  outcome.campaigns = (await api.communications.campaigns.list({ limit: 100 })).length;
  return outcome;
}
