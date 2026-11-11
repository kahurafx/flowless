// Dev data for Payments and the public API (Phase 6), for MAJISAFI. Written through the real API as
// the owner, like the rest of the seed: fake M-Pesa credentials, M-Pesa confirmations delivered through
// the callback intake and processed by the job runner (as the worker would), manual receipts, a claim,
// a reconciliation run, an API key and a webhook endpoint. Every step looks before it writes, so a
// re-run changes nothing. No secret is printed or kept: the callback token and the API token are used
// (or dropped) in memory; the fake provider values below are obviously not real.
import { createCaller, jobs, receiveCallback, runJobs } from "@flowless/api";
import type { Database } from "@flowless/db";

type Api = ReturnType<typeof createCaller>;

export interface PaymentsSeedContext {
  /** The owner. */
  api: Api;
  /** The runtime connection: callbacks arrive on it and the job runner works it, as the worker does. */
  db: Database;
  /** Delivers outbox events (receipts, state changes) as the worker would. */
  drain: () => Promise<unknown>;
}

export interface PaymentsSeedOutcome {
  /** True when the dev environment has no PAYMENT_CREDENTIALS_KEY, so provider data was skipped. */
  skippedProvider: boolean;
  payments: number;
  suspense: number;
  reconciliationRuns: number;
}

/** Fixed ids make the manual receipts idempotent: the same id replays. */
const RECEIPT_IDS = {
  cash: "5eed0000-0000-4000-8000-000000000001",
  cheque: "5eed0000-0000-4000-8000-000000000002",
  bulk: "5eed0000-0000-4000-8000-000000000003",
} as const;

const nairobiToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });
/** Daraja's yyyyMMddHHmmss, in East Africa Time, for a moment a few minutes ago. */
const darajaTime = (minutesAgo: number) => {
  const t = new Date(Date.now() - minutesAgo * 60_000);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(t).map((p) => [p.type, p.value]));
  return `${parts.year}${parts.month}${parts.day}${parts.hour}${parts.minute}${parts.second}`;
};

async function settle(cx: PaymentsSeedContext) {
  // Queue the callbacks' jobs, run them to the end, deliver what they published.
  for (let i = 0; i < 20; i += 1) {
    const result = await runJobs(cx.db, jobs, { batch: 20 });
    if (result.claimed === 0) break;
  }
  await cx.drain();
}

export async function seedPaymentsData(cx: PaymentsSeedContext): Promise<PaymentsSeedOutcome> {
  const { api } = cx;
  const outcome: PaymentsSeedOutcome = { skippedProvider: false, payments: 0, suspense: 0, reconciliationRuns: 0 };

  const accounts = (await api.accounts.list({ limit: 200 })).filter((a) => a.commercialStatus === "ACTIVE").sort((a, b) => a.number.localeCompare(b.number));
  if (accounts.length < 3) {
    console.warn("Payments seed: fewer than three active accounts, so no payments were seeded");
    return outcome;
  }
  const [first, second, third] = [accounts[0]!, accounts[1]!, accounts[2]!];
  const { currency } = await api.organization.settings();

  /* ---------- M-Pesa (fake credentials), then confirmations through the callback intake ---------- */
  const existing = (await api.payments.queue({ limit: 200, channels: ["mpesa_c2b"] })).items;
  const seeded = (reference: string) => existing.some((p) => p.providerReference === reference);
  if (!process.env.PAYMENT_CREDENTIALS_KEY) {
    outcome.skippedProvider = true;
    console.warn("Payments seed: PAYMENT_CREDENTIALS_KEY is not set, so provider credentials and M-Pesa payments were skipped");
  } else {
    const [mpesa] = (await api.payments.credentials.list()).filter((c) => c.provider === "mpesa");
    const wanted = ["FLWSEED001", "FLWSEED002", "FLWSEED003", "FLWSEED004"].filter((r) => !seeded(r));
    let token: string | null = null;
    if (!mpesa?.configured) {
      const saved = await api.payments.credentials.set({
        provider: "mpesa",
        expectedVersion: 0,
        reason: "Dev seed: fake sandbox credentials",
        credentials: {
          environment: "sandbox",
          shortcode: "174379",
          shortcodeType: "paybill",
          consumerKey: "dev-fake-consumer-key",
          consumerSecret: "dev-fake-consumer-secret",
          passkey: "dev-fake-passkey",
          validationEnabled: false,
          currency,
        },
      });
      token = saved.callbackToken;
    } else if (wanted.length > 0) {
      // Credentials from an earlier run but some payments missing: a fresh callback URL is the only way to learn the token (dev only).
      token = (await api.payments.credentials.rotateCallbackSecret({ provider: "mpesa", reason: "Dev seed: needed a callback token" })).callbackToken;
    }
    if (token && wanted.length > 0) {
      const sample: Record<string, { amount: string; account: string; phone: string; name: string; minutesAgo: number }> = {
        // Matched on the account number and posted (allocated, with a receipt).
        FLWSEED001: { amount: "1250.00", account: first.number, phone: "254700000101", name: "Seed Payer One", minutesAgo: 90 },
        // The payer typed an account that does not exist: suspense.
        FLWSEED002: { amount: "800.00", account: "KW-UNKNOWN-9", phone: "254700000102", name: "Seed Payer Two", minutesAgo: 75 },
        // Another posted payment, to a second account.
        FLWSEED003: { amount: "3400.00", account: second.number, phone: "254700000103", name: "Seed Payer Three", minutesAgo: 60 },
        // Nothing typed: suspense, and the one a person will reject (so it ends reversed).
        FLWSEED004: { amount: "150.00", account: "", phone: "254700000104", name: "Seed Payer Four", minutesAgo: 30 },
      };
      for (const reference of wanted) {
        const s = sample[reference]!;
        const body = JSON.stringify({ TransactionType: "Pay Bill", TransID: reference, TransTime: darajaTime(s.minutesAgo), TransAmount: s.amount, BusinessShortCode: "174379", BillRefNumber: s.account, MSISDN: s.phone, FirstName: s.name.split(" ")[0], LastName: s.name.split(" ").slice(1).join(" ") });
        const answered = await receiveCallback(cx.db, { provider: "mpesa", token, kind: "confirmation", rawBody: body, headers: {} });
        if (answered.status !== 200) throw new Error(`The seed's M-Pesa confirmation ${reference} was refused (${answered.status})`);
      }
      await settle(cx);
    }
  }

  /* ---------- manual receipts (P-09): posted, in suspense, and waiting for approval ---------- */
  await api.payments.receipts.record({ id: RECEIPT_IDS.cash, channel: "cash", reference: "RB-SEED-0001", amount: 300_000n, currency, accountNumber: third.number, payerName: "Counter customer", note: "Dev seed: cash at the counter" });
  await api.payments.receipts.record({ id: RECEIPT_IDS.cheque, channel: "cheque", reference: "CHQ-SEED-0001", amount: 560_000n, currency, accountNumber: "NO-SUCH-ACCOUNT", payerName: "Cheque payer", note: "Dev seed: account number unreadable" });
  try {
    await api.payments.receipts.record({ id: RECEIPT_IDS.bulk, channel: "bulk", reference: "BULK-SEED-0001", amount: 25_000_000n, currency, accountNumber: first.number, payerName: "Reseller", note: "Dev seed: large receipt, waits for an approval" });
  } catch (error) {
    // Repeating a large receipt that still waits for its approval is a CONFLICT (a known gap), which here means "already there".
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "CONFLICT")) throw error;
  }
  await settle(cx);

  // FLWSEED004 is rejected by a person with a reason, so the queue shows a reversed payment too.
  const open = (await api.payments.suspense.list({ limit: 100 })).find((p) => p.providerReference === "FLWSEED004");
  if (open) await api.payments.suspense.reject({ paymentEventId: open.id, reason: "Dev seed: no account number and no way to trace the payer" });

  // A claim by transaction code for the suspense payment: the provider's account number does not agree, so it waits for review.
  await api.payments.claims.record({ transactionCode: "FLWSEED002", accountNumber: second.number, note: "Dev seed: caller says this code is theirs" });
  await settle(cx);

  /* ---------- daily reconciliation for today ---------- */
  const today = nairobiToday();
  const runs = await api.payments.reconciliation.runs({ from: today, to: today, limit: 5 });
  if (runs.length === 0) await api.payments.reconciliation.run({ day: today });
  outcome.reconciliationRuns = (await api.payments.reconciliation.runs({ from: today, to: today, limit: 5 })).length;
  await cx.drain();

  /* ---------- public API key and a webhook endpoint (K-11); tokens are never kept ---------- */
  if (!(await api.integrations.apiKeys.list()).some((k) => k.name === "Dev read-only key")) {
    await api.integrations.apiKeys.create({ name: "Dev read-only key", permissions: ["accounts:read", "payments:read"], rateLimitPerMinute: 60 });
  }
  const hook = "https://example.com/hooks/flowless-dev";
  if (!(await api.integrations.webhooks.list()).some((e) => e.url === hook)) {
    const subscribable = (await api.integrations.webhooks.eventTypes()).map((e) => e.type).filter((t) => t.startsWith("payments."));
    if (subscribable.length > 0) await api.integrations.webhooks.create({ url: hook, description: "Dev seed endpoint (example.com; deliveries will not succeed)", eventTypes: subscribable });
  }

  const queue = await api.payments.queue({ limit: 200 });
  outcome.payments = queue.items.length;
  outcome.suspense = (await api.payments.suspense.list({ limit: 100 })).length;
  return outcome;
}
