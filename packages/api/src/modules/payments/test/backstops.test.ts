import { withTenant } from "@flowless/db";
import { activationConfigSchema } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { systemEnv } from "../../../kernel/action-env";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { runJobs } from "../../../kernel/jobs";
import { createMemoryStorage } from "../../../kernel/storage";
import { createCaller } from "../../../root";
import { sessionOf } from "../../../test-support";
import { jobs } from "../../../wiring";
import { activationSetting } from "../../accounts";
import { claimPayment, ingestPayment, pendingClaimsByAccount, receiveCallback, reconcileDay, setHttp, sweepProviderPolling, type IngestInput } from "..";
import { expectCode, setupPaymentsEnv, type PaymentsEnv } from "./test-support";

/*
 * P6-5: the backstops. Polling recovers a dropped STK callback exactly once; a bank statement
 * file is staged, previewed and committed through ingestPayment without double posting; claims by
 * transaction code never apply on the claimer's word alone. No network: the HTTP client is a fake.
 */

process.env.PAYMENT_CREDENTIALS_KEY = randomBytes(32).toString("base64");

let env: PaymentsEnv;
let zone: string;
let mpesaToken = "";
const memory = createMemoryStorage();
const MODULES = ["accounts", "tariffs", "billing", "payments"] as const;
const MPESA = { environment: "sandbox", shortcode: "174379", shortcodeType: "paybill", consumerKey: "consumer-key-ABCDEFGH", consumerSecret: "consumer-secret-SECRET1", passkey: "passkey-passkey-SECRET2", validationEnabled: false, currency: "KES" } as const;

beforeAll(async () => {
  env = await setupPaymentsEnv();
  await setEntitlements(env.t.app, env.orgA, [...MODULES]);
  await setEntitlements(env.t.app, env.orgB, [...MODULES]);
  const scheme = await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" });
  zone = (await env.admin.hierarchy.createArea({ level: "zone", code: "Z1", name: "Zone 1", parentId: scheme.id })).id;
  const current = (await env.admin.config.list()).find((s) => s.key === activationSetting.key)!;
  await env.admin.config.set({
    key: activationSetting.key,
    value: activationConfigSchema.parse({ gates: { payment_threshold: { enabled: false }, meter_installed: { enabled: false }, initial_reading: { enabled: false } } }),
    expectedVersion: current.version,
  });
  mpesaToken = (await env.admin.payments.credentials.set({ provider: "mpesa", credentials: MPESA, expectedVersion: 0, reason: "Go live" })).callbackToken!;
});
afterAll(() => env?.t.stop());
afterEach(() => setHttp());

async function account() {
  const customer = await env.admin.accounts.customers.create({ type: "person", name: `Holder ${randomUUID().slice(0, 6)}`, contacts: [] });
  const a = await env.admin.accounts.create({ customerId: customer.id });
  await env.admin.accounts.activate({ accountId: a.id, reason: "Test" });
  await env.admin.accounts.servicePoints.create({ accountId: a.id, address: "Plot 1", location: { lat: -1.2, lng: 36.9 }, zoneId: zone, connectionStatus: "CONNECTED" });
  return a;
}

const ingest = (input: IngestInput) => withTenant(env.t.app, env.orgA, (tx) => ingestPayment(systemEnv(tx, env.orgA), input));
const runAll = async () => {
  for (let i = 0; i < 10; i += 1) {
    await env.t.admin.execute(sql`update kernel.job set run_at = now() where status not in ('done', 'failed')`);
    if ((await runJobs(env.t.app, jobs)).claimed === 0) return;
  }
};
const stateOf = async (reference: string) =>
  (
    await env.rows<{ to_state: string }>(
      sql`select t.to_state from payments.payment_transition t join payments.payment_event e on e.id = t.payment_event_id and e.organization_id = t.organization_id
          where e.provider_reference = ${reference} and e.duplicate_of_event_id is null and e.organization_id = ${env.orgA} order by t.step desc limit 1`,
    )
  )[0]?.to_state;
const allocations = async (accountId: string) =>
  (await env.rows<{ n: string }>(sql`select count(*)::text as n from payments.payment_transition where organization_id = ${env.orgA} and to_state = 'allocated' and account_id = ${accountId}`))[0]!.n;
let windows = 0;
/** A sweep in its own five minute window, so repeated calls in one test do not collapse into one job. */
const sweep = () => sweepProviderPolling(env.t.app, { now: new Date(Date.now() + ++windows * 3_600_000) });
const age = (reference: string) => env.t.admin.execute(sql`update payments.payment_event set recorded_at = now() - interval '10 minutes' where provider_reference = ${reference} and organization_id = ${env.orgA}`);
const setPolling = async (value: Record<string, unknown>) => {
  const current = (await env.admin.config.list()).find((s) => s.key === "payments.polling")!;
  await env.admin.config.set({ key: "payments.polling", value, expectedVersion: current.version });
};

/** Daraja: pushes are accepted under `checkout`; status queries answer `query()`. */
function daraja(checkout: string, query: () => { status: number; json: unknown }) {
  setHttp(async (request) => {
    if (request.url.includes("/oauth/")) return { status: 200, json: { access_token: "tok" } };
    if (request.url.includes("stkpushquery")) return query();
    return { status: 200, json: { ResponseCode: "0", CheckoutRequestID: checkout, MerchantRequestID: "m" } };
  });
}
const done = () => ({ status: 200, json: { ResultCode: "0", ResultDesc: "The service request is processed successfully." } });
const stkCallback = (checkout: string, receipt: string) => ({
  Body: { stkCallback: { MerchantRequestID: "m", CheckoutRequestID: checkout, ResultCode: 0, ResultDesc: "ok", CallbackMetadata: { Item: [{ Name: "Amount", Value: 100 }, { Name: "MpesaReceiptNumber", Value: receipt }, { Name: "PhoneNumber", Value: 254708374149 }] } } },
});
async function startPush(checkout: string, query: () => { status: number; json: unknown }) {
  const a = await account();
  daraja(checkout, query);
  await env.cashier().payments.initiateStk({ accountReference: a.number, phone: "0708374149", amount: 10_000n });
  await age(checkout);
  return a;
}

describe("provider status polling (P-07)", () => {
  it("recovers a dropped callback, posts once, and the late callback and the C2B copy are repeats", async () => {
    const a = await startPush("ws_CO_DROP", done);
    expect(await stateOf("ws_CO_DROP")).toBe("pending");

    expect(await sweep()).toBe(1); // only M-Pesa is configured
    await runAll();
    expect(await stateOf("ws_CO_DROP")).toBe("allocated");
    expect(await allocations(a.id)).toBe("1");

    // Safaricom's callback finally arrives: a repeat, nothing posts again.
    await receiveCallback(env.t.app, { provider: "mpesa", token: mpesaToken, kind: "stk", rawBody: JSON.stringify(stkCallback("ws_CO_DROP", "RCPT100DROP")), headers: {} });
    await runAll();
    expect(await stateOf("ws_CO_DROP")).toBe("allocated");
    expect(await allocations(a.id)).toBe("1");
    expect(await env.rows(sql`select 1 from payments.payment_event where organization_id = ${env.orgA} and duplicate_of_event_id is not null and provider_reference = 'ws_CO_DROP'`)).toHaveLength(1);
    // It taught us the receipt number, so the paybill's C2B confirmation of the same money is a repeat too.
    expect(await env.rows(sql`select 1 from payments.payment_alias where organization_id = ${env.orgA} and reference = 'RCPT100DROP'`)).toHaveLength(1);
    const c2b = await ingest({ channel: "mpesa_c2b", providerReference: "RCPT100DROP", amount: 10_000n, currency: "KES", accountReference: a.number });
    expect(c2b).toMatchObject({ outcome: "duplicate", state: "duplicate" });
    expect(await allocations(a.id)).toBe("1");
  });

  it("is idempotent per window, skips young payments, and leaves a still-pending push alone", async () => {
    const a = await account();
    daraja("ws_CO_WAIT", () => ({ status: 200, json: { errorCode: "500.001.1001", errorMessage: "The transaction is being processed" } }));
    await env.cashier().payments.initiateStk({ accountReference: a.number, phone: "0708374149", amount: 10_000n });
    const key = `payments.poll:${env.orgA}:mpesa:`;
    const now = new Date();
    await runAll(); // anything left from earlier tests
    // Too young to ask about: the job runs and checks nothing.
    await sweepProviderPolling(env.t.app, { now });
    await runAll();
    expect(await stateOf("ws_CO_WAIT")).toBe("pending");
    expect(await env.rows(sql`select 1 from kernel.job where idempotency_key like ${`${key}%`} and status = 'done'`).then((r) => r.length)).toBeGreaterThan(0);
    // The same window again queues nothing.
    expect(await sweepProviderPolling(env.t.app, { now })).toBe(0);
    await age("ws_CO_WAIT");
    expect(await sweep()).toBe(1);
    await runAll();
    expect(await stateOf("ws_CO_WAIT")).toBe("pending");
    expect(await allocations(a.id)).toBe("0");
  });

  it("fails a push the provider says failed, and one that never completes", async () => {
    await startPush("ws_CO_CANCEL", () => ({ status: 200, json: { ResultCode: "1032", ResultDesc: "Request cancelled by user" } }));
    await sweep();
    await runAll();
    expect(await stateOf("ws_CO_CANCEL")).toBe("failed");

    await startPush("ws_CO_OLD", () => ({ status: 200, json: { errorCode: "500.001.1001" } }));
    await setPolling({ enabled: true, minAgeMinutes: 5, giveUpAfterHours: 1, batch: 50 });
    await env.t.admin.execute(sql`update payments.payment_event set recorded_at = now() - interval '3 hours' where provider_reference = 'ws_CO_OLD'`);
    await sweep();
    await runAll();
    expect(await stateOf("ws_CO_OLD")).toBe("failed");
    expect(await env.rows(sql`select 1 from payments.payment_transition where reason like 'No result from M-Pesa after 1 hours%'`)).toHaveLength(1);
    await setPolling({ enabled: true, minAgeMinutes: 5, giveUpAfterHours: 48, batch: 50 });
  });

  it("turns a payment it cannot check into an exception with an age, and resolves it when the check works", async () => {
    await startPush("ws_CO_FLAKY", () => {
      throw new Error("Daraja is down");
    });
    await sweep();
    await runAll();
    expect(await stateOf("ws_CO_FLAKY")).toBe("pending");
    const open = await env.rows<{ type: string; status: string; raised_at: Date }>(sql`select type, status, raised_at from kernel.exception where organization_id = ${env.orgA} and dedupe_key like 'payments.poll:%' and status <> 'resolved'`);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ type: "JOB_FAILURE" });
    expect(open[0]!.raised_at).toBeTruthy();

    daraja("ws_CO_FLAKY", done);
    await sweep();
    await runAll();
    expect(await stateOf("ws_CO_FLAKY")).toBe("allocated");
    expect(await env.rows(sql`select 1 from kernel.exception where organization_id = ${env.orgA} and dedupe_key like 'payments.poll:%' and status <> 'resolved'`)).toHaveLength(0);
  });

  it("does nothing when polling is switched off", async () => {
    await startPush("ws_CO_OFF", done);
    await setPolling({ enabled: false, minAgeMinutes: 5, giveUpAfterHours: 48, batch: 50 });
    expect(await sweep()).toBe(0);
    await runAll();
    expect(await stateOf("ws_CO_OFF")).toBe("pending");
    await setPolling({ enabled: true, minAgeMinutes: 5, giveUpAfterHours: 48, batch: 50 });
    await sweep();
    await runAll();
    expect(await stateOf("ws_CO_OFF")).toBe("allocated");
  });

  it("settles a push whose receipt already arrived as a C2B confirmation, and holds a look-alike that follows polling", async () => {
    // The C2B confirmation comes first; the STK callback then carries the same receipt number.
    const a = await account();
    daraja("ws_CO_RACE", done);
    await env.cashier().payments.initiateStk({ accountReference: a.number, phone: "0708374149", amount: 10_000n });
    await ingest({ channel: "mpesa_c2b", providerReference: "RCPT100RACE", amount: 10_000n, currency: "KES", accountReference: a.number });
    await receiveCallback(env.t.app, { provider: "mpesa", token: mpesaToken, kind: "stk", rawBody: JSON.stringify(stkCallback("ws_CO_RACE", "RCPT100RACE")), headers: {} });
    await runAll();
    expect(await stateOf("ws_CO_RACE")).toBe("failed");
    expect(await stateOf("RCPT100RACE")).toBe("allocated");
    expect(await allocations(a.id)).toBe("1");

    // Polling completed this push (no receipt number known); a C2B of the same amount and account is held for a person.
    const b = await startPush("ws_CO_LOOK", done);
    await sweep();
    await runAll();
    expect(await stateOf("ws_CO_LOOK")).toBe("allocated");
    const held = await ingest({ channel: "mpesa_c2b", providerReference: "RCPT100LOOK", amount: 10_000n, currency: "KES", accountReference: b.number });
    expect(held.state).toBe("unmatched");
    expect(await allocations(b.id)).toBe("1");
    const detail = await env.admin.payments.get({ paymentEventId: held.eventId });
    expect(detail.payment.stateReason).toMatch(/Possible repeat of M-Pesa push payment ws_CO_LOOK/);
  });
});

describe("bank statement import (P-01, P-07)", () => {
  const storage = memory.storage;
  const as = (m: keyof PaymentsEnv["members"]) => createCaller({ db: env.pool.db, session: sessionOf(env.members[m]), storage });
  const setFormat = async (value: Record<string, unknown>) => {
    const current = (await env.admin.config.list()).find((s) => s.key === "payments.statement_format")!;
    await env.admin.config.set({ key: "payments.statement_format", value, expectedVersion: current.version });
  };
  async function upload(batchId: string, csv: string) {
    const bytes = new TextEncoder().encode(csv);
    const id = randomUUID();
    const caller = as("admin");
    const { upload: up } = await caller.files.announce({ id, subjectKind: "payment_statement", subjectId: batchId, fileName: "statement.csv", mimeType: "text/csv", sizeBytes: bytes.length });
    memory.putBytes(up!.url.replace("memory://", ""), bytes);
    expect((await caller.files.confirm({ id })).problem).toBeNull();
    return id;
  }

  beforeAll(async () => {
    await setFormat({ channel: "bank", currency: "KES", delimiter: ",", hasHeader: true, skipLines: 0, dateFormat: "DD/MM/YYYY", columns: { reference: "Reference", amount: "Amount", date: "Date", accountReference: "Account", payerName: "Name" } });
  });

  it("stages with an error report, previews, and commits through ingestPayment without double posting", async () => {
    const a = await account();
    const b = await account();
    // Already delivered by the bank's API (same channel and reference).
    await ingest({ channel: "bank", providerReference: "BNK-API-1", amount: 250_000n, currency: "KES", accountReference: a.number });
    const csv = [
      "Date,Reference,Amount,Account,Name",
      `01/03/2025,BNK-API-1,"2,500.00",${a.number},Alice`,
      `02/03/2025,BNK-NEW-1,1000.50,${b.number},Bob`,
      "02/03/2025,BNK-NEW-2,300.00,NO-SUCH,Carol",
      "03/03/2025,BNK-BAD,abc,,Dan",
      "32/03/2025,BNK-BAD-DATE,10.00,,Eve",
      "",
    ].join("\r\n");
    const batchId = randomUUID();
    const fileId = await upload(batchId, csv);

    const staged = await as("admin").payments.statements.stage({ batchId, fileId });
    expect(staged).toMatchObject({ rowCount: 5, validCount: 3, errorCount: 2, skippedCount: 0, replayed: false, committedAt: null });
    expect((await as("admin").payments.statements.stage({ batchId, fileId })).replayed).toBe(true);

    const detail = await as("admin").payments.statements.get({ batchId });
    expect(detail.rows.filter((r) => r.errors.length).map((r) => [r.rowNumber, r.errors[0]])).toEqual([
      [5, '"abc" is not an amount'],
      [6, '"32/03/2025" is not a DD/MM/YYYY date'],
    ]);

    // Dry run: writes nothing, and knows the API row is a repeat.
    const before = await env.rows(sql`select 1 from payments.payment_event where organization_id = ${env.orgA}`);
    const preview = await as("admin").payments.statements.preview({ batchId });
    expect(preview.counts).toEqual({ would_post: 1, would_be_unmatched: 1, duplicate: 1, rejected: 2, skipped: 0 });
    expect(await env.rows(sql`select 1 from payments.payment_event where organization_id = ${env.orgA}`)).toHaveLength(before.length);

    await expectCode(as("admin").payments.statements.commit({ batchId }), "PRECONDITION_FAILED", /error/);
    const committed = await as("admin").payments.statements.commit({ batchId, allowErrors: true });
    expect(committed.counts).toEqual({ recorded: 2, advanced: 0, duplicate: 1, rejected: 2, skipped: 0, failed: 0 });
    expect(await stateOf("BNK-NEW-1")).toBe("allocated");
    expect(await stateOf("BNK-NEW-2")).toBe("unmatched");
    expect(await allocations(a.id)).toBe("1"); // the API row posted once; the statement's copy did not post
    const rows = (await as("admin").payments.statements.get({ batchId })).rows;
    expect(rows.find((r) => r.reference === "BNK-API-1")).toMatchObject({ outcome: "duplicate" });
    expect(rows.find((r) => r.reference === "BNK-NEW-1")).toMatchObject({ outcome: "recorded", amount: 100_050n });

    // Committing again replays; uploading the same statement as a new batch posts nothing new.
    expect((await as("admin").payments.statements.commit({ batchId, allowErrors: true })).replayed).toBe(true);
    const again = randomUUID();
    await as("admin").payments.statements.stage({ batchId: again, fileId: await upload(again, csv) });
    const second = await as("admin").payments.statements.commit({ batchId: again, allowErrors: true });
    expect(second.counts).toMatchObject({ recorded: 0, duplicate: 3, rejected: 2 });
    expect(await allocations(a.id)).toBe("1");
    expect(await allocations(b.id)).toBe("1");
    expect((await as("admin").payments.statements.list()).map((s) => s.batchId)).toContain(again);
    expect(await env.rows(sql`select 1 from kernel.audit_log where organization_id = ${env.orgA} and action = 'payments.statement_committed'`)).toHaveLength(2);
  });

  it("reads a debit/credit layout, rejects a file that does not match the mapping, and needs the right permission", async () => {
    await setFormat({ channel: "bank", currency: "KES", delimiter: ";", hasHeader: true, skipLines: 1, dateFormat: "YYYY-MM-DD", columns: { reference: 1, credit: "Credit", date: "Value date", narrative: "Details" }, accountPattern: "ACC[:\\s]+([A-Z0-9-]+)" });
    const a = await account();
    const csv = ["Statement for March;;;", "Ref;Value date;Debit;Credit;Details", `S-1;2025-03-01;;500.00;Deposit ACC: ${a.number} thanks`, "S-2;2025-03-01;80.00;;Bank charge"].join("\n");
    const batchId = randomUUID();
    const staged = await as("admin").payments.statements.stage({ batchId, fileId: await upload(batchId, csv) });
    expect(staged).toMatchObject({ rowCount: 2, validCount: 1, skippedCount: 1, errorCount: 0 });
    const committed = await as("admin").payments.statements.commit({ batchId });
    expect(committed.counts).toMatchObject({ recorded: 1, skipped: 1 });
    expect(await stateOf("S-1")).toBe("allocated");

    const other = randomUUID();
    await expectCode(as("admin").payments.statements.stage({ batchId: other, fileId: await upload(other, "Reference,Amount\nX,1") }), "BAD_REQUEST", /not in the header/);
    await expectCode(env.cashier().payments.statements.commit({ batchId }), "FORBIDDEN");
    await expectCode(as("cashier").files.announce({ id: randomUUID(), subjectKind: "payment_statement", subjectId: randomUUID(), fileName: "x.csv", mimeType: "text/csv", sizeBytes: 5 }), "NOT_FOUND");
    expect(await env.rows(sql`select 1 from payments.statement_batch where organization_id = ${env.orgB}`)).toHaveLength(0);
  });
});

describe("claim by transaction code (P-07)", () => {
  const staffClaim = (transactionCode: string, accountNumber: string, note = "") => env.cashier().payments.claims.record({ transactionCode, accountNumber, note });

  it("a pending claim for a code that has not arrived is settled when the payment arrives matched to the claimed account", async () => {
    const a = await account();
    const claimed = await staffClaim("qk12abc", a.number, "Customer says paid by phone");
    expect(claimed).toMatchObject({ status: "pending_review", replayed: false });
    expect(await staffClaim("QK12ABC", a.number)).toMatchObject({ claimId: claimed.claimId, replayed: true });
    expect((await env.admin.payments.claims.list({})).find((c) => c.id === claimed.claimId)).toMatchObject({ status: "open", payment: null, accountNumber: a.number.toUpperCase() });
    const pending = await withTenant(env.t.app, env.orgA, (tx) => pendingClaimsByAccount(tx, [a.id]));
    expect(pending.get(a.id)).toMatchObject([{ claimId: claimed.claimId, transactionCode: "QK12ABC", paymentArrived: false }]);

    await ingest({ channel: "mpesa_c2b", providerReference: "QK12ABC", amount: 5_000n, currency: "KES", accountReference: a.number });
    const done = (await env.admin.payments.claims.list({ status: "all" })).find((c) => c.id === claimed.claimId)!;
    expect(done).toMatchObject({ status: "confirmed", payment: { state: "allocated" } });
    expect((await withTenant(env.t.app, env.orgA, (tx) => pendingClaimsByAccount(tx, [a.id]))).size).toBe(0);
  });

  it("a claim for an existing payment already on that account is closed, on another account it waits for staff and never moves money", async () => {
    const a = await account();
    const b = await account();
    await ingest({ channel: "mpesa_c2b", providerReference: "QK34DEF", amount: 7_000n, currency: "KES", accountReference: a.number });
    expect(await withTenant(env.t.app, env.orgA, (tx) => claimPayment(systemEnv(tx, env.orgA), { transactionCode: "QK34DEF", accountNumber: a.number }))).toMatchObject({ status: "applied" });

    const wrong = await staffClaim("QK34DEF", b.number);
    expect(wrong.status).toBe("pending_review");
    expect(await stateOf("QK34DEF")).toBe("allocated");
    expect(await allocations(b.id)).toBe("0");
    // Confirming a claim on a payment allocated elsewhere is refused: reverse it first.
    await expectCode(env.cashier().payments.claims.confirm({ claimId: wrong.claimId, reason: "Customer insists" }), "CONFLICT", /another account/);
    await env.cashier().payments.claims.reject({ claimId: wrong.claimId, reason: "Provider put it on the right account" });
    await expectCode(env.cashier().payments.claims.reject({ claimId: wrong.claimId, reason: "again" }), "CONFLICT", /already rejected/);
  });

  it("an unmatched payment stays in suspense until staff confirm; the queue flags it; competing claims lose", async () => {
    const a = await account();
    const b = await account();
    const ref = await ingest({ channel: "mpesa_c2b", providerReference: "QK56GHI", amount: 9_000n, currency: "KES", accountReference: "TYPO-1" });
    expect(ref.state).toBe("unmatched");

    // Whoever claims it, the provider's (wrong) account number is not the claimed one: nothing is applied.
    const first = await staffClaim("QK56GHI", a.number);
    const second = await staffClaim("QK56GHI", b.number);
    expect([first.status, second.status]).toEqual(["pending_review", "pending_review"]);
    expect(await stateOf("QK56GHI")).toBe("unmatched");
    const queue = await env.admin.payments.queue({ search: "QK56GHI" });
    expect(queue.items[0]).toMatchObject({ openClaims: 2 });
    expect((await env.admin.payments.get({ paymentEventId: ref.eventId })).payment.openClaims).toBe(2);
    expect((await env.admin.payments.claims.list({})).filter((c) => c.transactionCode === "QK56GHI").map((c) => c.payment?.state)).toEqual(["unmatched", "unmatched"]);

    await expectCode(env.clerk().payments.claims.confirm({ claimId: first.claimId, reason: "x" }), "FORBIDDEN");
    await env.cashier().payments.claims.confirm({ claimId: first.claimId, reason: "Phone number matches the holder" });
    expect(await stateOf("QK56GHI")).toBe("allocated");
    expect(await allocations(a.id)).toBe("1");
    expect(await allocations(b.id)).toBe("0");
    const all = await env.admin.payments.claims.list({ status: "all" });
    expect(all.find((c) => c.id === first.claimId)).toMatchObject({ status: "confirmed" });
    expect(all.find((c) => c.id === second.claimId)).toMatchObject({ status: "superseded" });
    expect((await env.admin.payments.queue({ search: "QK56GHI" })).items[0]).toMatchObject({ openClaims: 0 });
    // The suspense exception is closed with the assignment, and the decisions are audited.
    expect(await env.rows(sql`select 1 from kernel.exception where organization_id = ${env.orgA} and dedupe_key = ${`payments.unmatched:${ref.eventId}`} and status = 'resolved'`)).toHaveLength(1);
    expect((await env.rows<{ action: string }>(sql`select action from kernel.audit_log where organization_id = ${env.orgA} and action like 'payments.claim_%' and subject_id = ${first.claimId} order by occurred_at`)).map((r) => r.action)).toEqual(["payments.claim_recorded", "payments.claim_confirmed"]);
  });

  it("does not reveal whether a code exists, refuses to confirm a payment that has not arrived, and ignores tenants", async () => {
    const a = await account();
    const missing = await staffClaim("NOSUCHCODE1", a.number);
    const unknownAccount = await staffClaim("NOSUCHCODE2", "ACCOUNT-DOES-NOT-EXIST");
    expect([missing.status, unknownAccount.status]).toEqual(["pending_review", "pending_review"]);
    await expectCode(env.cashier().payments.claims.confirm({ claimId: missing.claimId, reason: "x" }), "CONFLICT", /not arrived/);
    await expectCode(env.cashier().payments.claims.confirm({ claimId: unknownAccount.claimId, reason: "x" }), "CONFLICT", /not arrived|No account/);
    // Tenant B sees none of it.
    expect(await env.outsider().payments.claims.list({ status: "all" })).toEqual([]);
    await expectCode(env.outsider().payments.claims.confirm({ claimId: missing.claimId, reason: "x" }), "NOT_FOUND");
  });
});

describe("bank statements feed the three-way reconciliation (P-08)", () => {
  const as = (m: keyof PaymentsEnv["members"]) => createCaller({ db: env.pool.db, session: sessionOf(env.members[m]), storage: memory.storage });
  async function upload(batchId: string, csv: string) {
    const bytes = new TextEncoder().encode(csv);
    const id = randomUUID();
    const { upload: up } = await as("admin").files.announce({ id, subjectKind: "payment_statement", subjectId: batchId, fileName: "s.csv", mimeType: "text/csv", sizeBytes: bytes.length });
    memory.putBytes(up!.url.replace("memory://", ""), bytes);
    await as("admin").files.confirm({ id });
    return id;
  }
  const reconcile = (day: string) =>
    withTenant(env.t.app, env.orgA, (tx) => reconcileDay({ ...systemEnv(tx, env.orgA), actor: { userId: env.members.admin.userId } }, { day, trigger: "manual" }));
  const kinds = async (runId: string) =>
    Object.fromEntries(
      (await env.rows<{ kind: string; payment_event_id: string | null }>(sql`select kind, payment_event_id from payments.reconciliation_item where run_id = ${runId} and payment_event_id is not null`)).map((r) => [r.payment_event_id, r.kind]),
    );

  it("a committed statement is the provider report for the days it spans, and only for those", async () => {
    const current = (await env.admin.config.list()).find((s) => s.key === "payments.statement_format")!;
    await env.admin.config.set({
      key: "payments.statement_format",
      value: { channel: "bank", currency: "KES", delimiter: ",", hasHeader: true, skipLines: 0, dateFormat: "DD/MM/YYYY", columns: { reference: "Reference", amount: "Amount", date: "Date", accountReference: "Account" } },
      expectedVersion: current.version,
    });
    const a = await account();
    const at = (iso: string) => new Date(`${iso}+03:00`);
    const bank = (reference: string, occurredAt: Date, amount = 100_000n) => ingest({ channel: "bank", providerReference: reference, amount, currency: "KES", accountReference: a.number, occurredAt });
    const ok = await bank("RC-OK", at("2025-03-10T09:00:00"));
    const diff = await bank("RC-DIFF", at("2025-03-11T09:00:00"), 100_000n);
    const absent = await bank("RC-ABSENT", at("2025-03-10T10:00:00"));
    const outside = await bank("RC-OUTSIDE", at("2025-03-20T10:00:00"));

    // Nothing staged or only staged: no provider side, the bank payments are unverified.
    const staged = randomUUID();
    await as("admin").payments.statements.stage({ batchId: staged, fileId: await upload(staged, `Date,Reference,Amount,Account\n20/03/2025,RC-OUTSIDE,1000.00,${a.number}\n`) });
    const before = await reconcile("2025-03-10");
    expect(before.totals.providerTotal).toBeNull();
    expect((await kinds(before.runId))[ok.eventId]).toBe("unverified");

    // Committed: 10 to 11 March are covered. RC-OK agrees, RC-DIFF differs, RC-ABSENT is missing, 20 March is still not compared.
    const batch = randomUUID();
    await as("admin").payments.statements.stage({ batchId: batch, fileId: await upload(batch, `Date,Reference,Amount,Account\n10/03/2025,RC-OK,1000.00,${a.number}\n11/03/2025,RC-DIFF,1200.00,${a.number}\n`) });
    await as("admin").payments.statements.commit({ batchId: batch });
    const day10 = await reconcile("2025-03-10");
    expect(day10.sources).toEqual([{ name: "payments.statement_import", channels: ["bank"] }]);
    const k10 = await kinds(day10.runId);
    expect(k10[ok.eventId]).toBe("matched");
    expect(k10[absent.eventId]).toBe("missing_at_provider");
    expect(day10.totals.providerTotal).toBe("100000");
    const day11 = await reconcile("2025-03-11");
    expect((await kinds(day11.runId))[diff.eventId]).toBe("amount_mismatch");
    expect(day11.totals.providerTotal).toBe("120000");

    const day20 = await reconcile("2025-03-20");
    expect(day20.sources).toEqual([]);
    expect((await kinds(day20.runId))[outside.eventId]).toBe("unverified");
  });
});
