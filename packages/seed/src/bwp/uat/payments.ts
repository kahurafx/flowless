// Payments (U-500 to U-513) and the public API (K-11): payments in each state on real accounts, suspense,
// claims, receipts waiting for approval, a bank feed that disagrees with the statement, reconciliation runs,
// and two sample statement files. M-Pesa and bank notices go through the callback intake with fake
// credentials; secrets stay in memory.
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { receiveCallback } from "@flowless/api";
import { fromMinor } from "../balances";
import { darajaTime, statementCsv } from "../history-plan";
import { scenarioId } from "../scenarios-plan";
import { settleUntil, type Uat } from "./shared";

export const API_KEY_NAME = "UAT read-only key";
/** A reserved name that never resolves: deliveries fail, and none leaves the machine. */
export const WEBHOOK_URL = "https://uat.invalid/hooks/bwp";
const SHORTCODE = "174379";
/** Fake, and only ever used to sign the seed's own bank notices. */
const BANK_SECRET = "dev-fake-bank-signing-secret";
const dataFile = (name: string) => new URL(`../../../data/bwp/${name}`, import.meta.url);
const nairobiDay = (at: Date) => new Date(at.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);

/** Every payment, newest first, duplicates included. */
export async function paymentQueue(uat: Uat) {
  const items = [];
  for (let cursor: string | undefined; ; ) {
    const page = await uat.ctx.api.payments.queue({ limit: 200, ...(cursor ? { cursor } : {}) });
    items.push(...page.items);
    if (!page.nextCursor) return items;
    cursor = page.nextCursor;
  }
}

/** The payment recorded under a reference (not its repeats). */
export async function paymentByReference(uat: Uat, reference: string) {
  const { items } = await uat.ctx.api.payments.queue({ limit: 200, search: reference });
  return items.find((p) => p.providerReference === reference && !p.duplicateOfEventId) ?? null;
}

async function integrations(uat: Uat) {
  const { api } = uat.ctx;
  if (!(await api.integrations.apiKeys.list()).some((k) => k.name === API_KEY_NAME)) {
    await api.integrations.apiKeys.create({ name: API_KEY_NAME, permissions: ["accounts:read", "payments:read"], rateLimitPerMinute: 60 });
  }
  if (!(await api.integrations.webhooks.list()).some((e) => e.url === WEBHOOK_URL)) {
    const eventTypes = (await api.integrations.webhooks.eventTypes()).map((e) => e.type).filter((t) => t.startsWith("payments."));
    await api.integrations.webhooks.create({ url: WEBHOOK_URL, description: "UAT endpoint (does not resolve, so deliveries fail)", eventTypes });
  }
}

export async function seedPayments(uat: Uat): Promise<void> {
  const { ctx, picks, sheet } = uat;
  const { api } = ctx;
  const p = picks.payments;
  const account = (number: string) => uat.account(number);
  // First, so every payment event that follows has somewhere to be delivered.
  await integrations(uat);

  /* ---------- M-Pesa confirmations ---------- */
  const phoneOwner = await account(p.suspensePhoneOwner);
  const receiptSms = await account(p.receiptSms);
  const mpesa = [
    { reference: "UATRCPT001", amount: "500.00", to: p.receiptSms, phone: receiptSms.phone, times: 1 },
    { reference: "UATDUP001", amount: "750.00", to: p.duplicate, phone: null, times: 2 },
    { reference: "UATSUSP001", amount: "800.00", to: "99999X", phone: phoneOwner.phone, times: 1 },
    { reference: "UATSUSP002", amount: "150.00", to: "", phone: null, times: 1 },
    // Unmatched and unclaimed: the code a portal customer claims (U-1106).
    { reference: "UATSUSP003", amount: "300.00", to: "99998X", phone: null, times: 1 },
  ];
  const missing: typeof mpesa = [];
  for (const m of mpesa) if (!(await paymentByReference(uat, m.reference))) missing.push(m);
  if (missing.length) {
    const { callbackToken } = await api.payments.credentials.rotateCallbackSecret({ provider: "mpesa", reason: "UAT: needed a callback token" });
    for (const m of missing) {
      const rawBody = JSON.stringify({ TransactionType: "Pay Bill", TransID: m.reference, TransTime: darajaTime(new Date()), TransAmount: m.amount, BusinessShortCode: SHORTCODE, BillRefNumber: m.to, ...(m.phone ? { MSISDN: m.phone } : {}) });
      for (let i = 0; i < m.times; i += 1) {
        const answered = await receiveCallback(ctx.db, { provider: "mpesa", token: callbackToken!, kind: "confirmation", rawBody, headers: {} });
        if (answered.status !== 200) throw new Error(`BWP UAT data: the M-Pesa confirmation ${m.reference} was refused (${answered.status})`);
      }
    }
    await settleUntil(ctx, "the M-Pesa payments", async () => {
      for (const m of missing) {
        const found = await paymentByReference(uat, m.reference);
        if (!found || found.state === "received") return false;
      }
      return true;
    });
  }

  /* ---------- manual receipts (U-502, U-503, U-505, U-511) ---------- */
  const manual = [
    { reference: "UAT-CASH-001", channel: "cash", amount: 60_000n, currency: "KES", to: p.cancellationPending, note: "Counter payment" },
    { reference: "UAT-CASH-002", channel: "cash", amount: 45_000n, currency: "KES", to: p.cancellationDone, note: "Counter payment" },
    { reference: "UAT-CHQ-001", channel: "cheque", amount: 560_000n, currency: "KES", to: "UNREADABLE", note: "The account number on the slip cannot be read" },
    // Money in a currency the account is not billed in: it matches the account but cannot post.
    { reference: "UAT-USD-001", channel: "cash", amount: 2_000n, currency: "USD", to: p.matchedOnly, note: "Paid in dollars" },
  ] as const;
  for (const r of manual) {
    if (await paymentByReference(uat, r.reference)) continue;
    await (await ctx.as("kariuki")).payments.receipts.record({ id: scenarioId(`receipt:${r.reference}`), channel: r.channel, reference: r.reference, amount: r.amount, currency: r.currency, accountNumber: r.to, note: r.note });
  }
  await settleUntil(ctx, "the counter receipts", async () => {
    for (const r of manual) if ((await paymentByReference(uat, r.reference))?.state === "received") return false;
    return (await paymentByReference(uat, "UAT-CASH-002")) !== null;
  });

  const approvals = async () => [...(await api.approvals.list({ view: "open", limit: 500 })), ...(await api.approvals.list({ view: "closed", limit: 500 }))];
  // A large receipt posts only after approval, so until then the approval is the only trace of it.
  if (!(await paymentByReference(uat, "UAT-BULK-001")) && !(await approvals()).some((a) => a.title.includes("UAT-BULK-001"))) {
    await (await ctx.as("kariuki")).payments.receipts.record({ id: scenarioId("receipt:UAT-BULK-001"), channel: "bulk", reference: "UAT-BULK-001", amount: 15_000_000n, currency: "KES", accountNumber: p.largeReceipt, note: "Bulk payment, waits for approval" });
  }

  for (const [reference, approve] of [["UAT-CASH-001", false], ["UAT-CASH-002", true]] as const) {
    const payment = (await paymentByReference(uat, reference))!;
    const subject = (await approvals()).filter((a) => a.kind === "payments.receipt_cancellation");
    const { receipt } = await api.payments.get({ paymentEventId: payment.id });
    let request = subject.find((a) => receipt && a.title.includes(receipt.number));
    if (!request && payment.state !== "reversed") {
      await (await ctx.as("kariuki")).payments.receipts.requestCancellation({ paymentEventId: payment.id, reasonCode: approve ? "WRONG_AMOUNT" : "WRONG_ACCOUNT", note: "The cashier keyed it wrongly" });
      request = (await approvals()).find((a) => a.kind === "payments.receipt_cancellation" && a.status === "pending" && a.title.includes(receipt!.number));
    }
    if (approve && request?.status === "pending") {
      await (await ctx.as("muthoni")).approvals.approve({ id: request.id, note: "Checked against the cash book" });
      await settleUntil(ctx, "the cancelled receipt", async () => (await paymentByReference(uat, reference))?.state === "reversed");
    }
  }

  const rejected = await paymentByReference(uat, "UATSUSP002");
  if (rejected?.state === "unmatched") {
    await (await ctx.as("muthoni")).payments.suspense.reject({ paymentEventId: rejected.id, reason: "No account number and no way to trace the payer" });
  }

  /* ---------- claims (U-508): neither is applied on the claimer's word ---------- */
  const claimed = await account(picks.collections.claimed);
  const wrong = await account(p.claimWrongAccount);
  const claims = await api.payments.claims.list({ status: "all", limit: 200 });
  for (const [transactionCode, to, note] of [
    ["UATCLAIM001", claimed.number, "Says they paid by M-Pesa; nothing has arrived"],
    ["UATSUSP001", wrong.number, "Says the suspense payment is theirs"],
  ] as const) {
    if (!claims.some((c) => c.transactionCode === transactionCode)) await (await ctx.as("kariuki")).payments.claims.record({ transactionCode, accountNumber: to, note });
  }

  /* ---------- the bank feed and reconciliation (U-510) ---------- */
  const history = (await paymentQueue(uat)).filter((q) => q.channel === "bank" && !q.duplicateOfEventId && q.providerReference !== "UATBANK001" && nairobiDay(q.occurredAt) <= "2026-11-18");
  // A day the November statement covers: only there is a payment the bank does not list a difference.
  const anchor = history.sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || a.providerReference.localeCompare(b.providerReference))[0];
  if (!anchor) throw new Error("BWP UAT data: no November bank payment");
  const day = nairobiDay(anchor.occurredAt);
  const bankNotices = [
    { eventId: "uat-bank-1", reference: "UATBANK001", amount: "900.00", to: p.bankNotInStatement },
    // The bank's feed repeats a statement line with another amount.
    { eventId: "uat-bank-2", reference: anchor.providerReference, amount: fromMinor(anchor.amount + 10_000n), to: anchor.accountNumber ?? "" },
  ];
  const queued = await paymentQueue(uat);
  const bankMissing = !queued.some((q) => q.providerReference === "UATBANK001") || !queued.some((q) => q.providerReference === anchor.providerReference && q.duplicateOfEventId);
  if (bankMissing) {
    const bank = (await api.payments.credentials.list()).find((c) => c.provider === "bank");
    const { callbackToken } = bank?.configured
      ? await api.payments.credentials.rotateCallbackSecret({ provider: "bank", reason: "UAT: needed a callback token" })
      : await api.payments.credentials.set({ provider: "bank", expectedVersion: 0, reason: "UAT: fake bank feed credentials", credentials: { baseUrl: "https://bank.invalid/api", apiKey: "dev-fake-bank-key", signingSecret: BANK_SECRET, accountNumber: "0000000000", currency: "KES" } });
    for (const n of bankNotices) {
      const rawBody = JSON.stringify({ eventId: n.eventId, reference: n.reference, amount: n.amount, currency: "KES", accountReference: n.to, status: "completed", timestamp: `${day}T12:00:00+03:00` });
      const headers = { "x-signature": createHmac("sha256", BANK_SECRET).update(rawBody).digest("hex") };
      const answered = await receiveCallback(ctx.db, { provider: "bank", token: callbackToken!, kind: "events", rawBody, headers });
      if (answered.status !== 200) throw new Error(`BWP UAT data: the bank notice ${n.reference} was refused (${answered.status})`);
    }
    await settleUntil(ctx, "the bank notices", async () => {
      const now = await paymentQueue(uat);
      return now.some((q) => q.providerReference === "UATBANK001" && q.state === "allocated") && now.some((q) => q.providerReference === anchor.providerReference && q.duplicateOfEventId);
    });
  }
  const today = nairobiDay(new Date());
  // The statement day last: it is the latest run, the one with differences, and it marks the pair as made, so a
  // re-run on a later day adds no run for that day.
  const ran = async (runDay: string) => (await api.payments.reconciliation.runs({ from: runDay, to: runDay, limit: 1 })).length > 0;
  if (!(await ran(day))) {
    for (const runDay of [today, day]) {
      if (await ran(runDay)) continue;
      await (await ctx.as("muthoni")).payments.reconciliation.run({ day: runDay });
      await ctx.drain();
    }
  }

  /* ---------- sample files for U-509 and U-1602 ---------- */
  const rows = [];
  for (const [i, number] of p.testerStatement.entries()) rows.push({ reference: `UATSTMT00${i + 1}`, number, amount: BigInt(30_000 + i * 5_000), at: new Date("2026-11-20T09:00:00+03:00"), channel: "bank" as const });
  rows.push({ reference: "UATSTMT004", number: "99999Y", amount: 25_000n, at: new Date("2026-11-20T10:00:00+03:00"), channel: "bank" as const });
  writeFileSync(dataFile("uat-statement.csv"), statementCsv(rows));
  writeFileSync(dataFile("uat-statement-broken.csv"), `Reference,Date,Amount,Account\nUATBROKEN1,2026-11-20,not-a-number,${p.testerStatement[0]}\nUATBROKEN2,31/31/2026,100.00,${p.testerStatement[1]}\n`);

  const cashier = await account(p.testerCash);
  sheet.add("U-500", "kariuki", `Queue: matched UAT-USD-001 (dollars, cannot post), allocated UATRCPT001, unmatched UATSUSP001, UATSUSP003 and UAT-CHQ-001, reversed UATSUSP002 and UAT-CASH-002, duplicate of ${anchor.providerReference}; reconciled bank payments. No payment can be left in the received state`);
  sheet.add("U-501", "kariuki", `UATRCPT001 on account ${p.receiptSms}`);
  sheet.add("U-502", "kariuki", `Record cash on account ${cashier.number}`);
  sheet.add("U-503", "kariuki", `UAT-BULK-001 (KES 150,000, account ${p.largeReceipt}) already waits for approval; record another large one`);
  sheet.add("U-504", "kariuki / mumbi@bwp.test", `UATDUP001 (account ${p.duplicate}) was sent twice and is posted once; a repeated M-Pesa notice adds no row. A repeat shown as duplicate: ${anchor.providerReference}. To send your own, rotate the M-Pesa callback secret to get the URL`);
  sheet.add("U-505", "kariuki", `Suspense: UATSUSP001 (candidate by phone: account ${p.suspensePhoneOwner}; claimed by ${p.claimWrongAccount}) and UAT-CHQ-001`);
  sheet.add("U-506", "muthoni", `Resolve UAT-CHQ-001 to any account; leave UATSUSP001 for the claim (U-508) and UATSUSP003 for U-1106`);
  sheet.add("U-507", "kariuki", `Overpay account ${cashier.number}; accounts already in credit show under Reports`);
  sheet.add("U-508", "muthoni", `Pending claims: UATCLAIM001 on account ${picks.collections.claimed}, UATSUSP001 on account ${p.claimWrongAccount}`);
  sheet.add("U-509", "muthoni", `Upload packages/seed/data/bwp/uat-statement.csv (accounts ${p.testerStatement.join(", ")} and one unknown), then upload it again`);
  sheet.add("U-510", "muthoni", `Run for ${day}: UATBANK001 (account ${p.bankNotInStatement}) missing at the bank, ${anchor.providerReference} repeated with another amount. The run for the day of the first seed is also there`);
  sheet.add("U-511", "muthoni", `Waiting for approval: cancel UAT-CASH-001 (account ${p.cancellationPending}). Already reversed: UAT-CASH-002 (account ${p.cancellationDone})`);
  sheet.add("U-512", "mumbi@bwp.test", "M-Pesa and bank credentials are saved (fake values)");
  sheet.add("U-513", "kariuki", `Account ${p.receiptSms}: payer phone ${receiptSms.phone}, receipt message for UATRCPT001`);
  sheet.add("U-1602", "muthoni", "Upload packages/seed/data/bwp/uat-statement-broken.csv as a statement");
}
