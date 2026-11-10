import { withTenant } from "@flowless/db";
import { activationConfigSchema } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { runJobs } from "../../../kernel/jobs";
import { jobs } from "../../../wiring";
import { activationSetting } from "../../accounts";
import { loadCredentials } from "../credentials";
import { receiveCallback, setHttp } from "..";
import type { HttpRequest } from "../providers/http";
import { hmacHex } from "../providers/util";
import { expectCode, setupPaymentsEnv, type PaymentsEnv } from "./test-support";

/*
 * P6-4: provider adapters, encrypted credentials and callbacks (P-01, P-11, NF-04, NF-20). No
 * network: the HTTP client is a fake. Org A and B are licensed for Payments, C is not.
 */

process.env.PAYMENT_CREDENTIALS_KEY = randomBytes(32).toString("base64");

let env: PaymentsEnv;
let zone: string;
const MODULES = ["accounts", "tariffs", "billing", "payments"] as const;

const MPESA = {
  environment: "sandbox",
  shortcode: "174379",
  shortcodeType: "paybill",
  consumerKey: "consumer-key-ABCDEFGH",
  consumerSecret: "consumer-secret-SECRET1",
  passkey: "passkey-passkey-SECRET2",
  validationEnabled: true,
  currency: "KES",
} as const;
const BANK = { baseUrl: "https://bank.test/api", apiKey: "bank-api-key-SECRET3", signingSecret: "bank-signing-secret-SECRET4", accountNumber: "0011223344", currency: "KES" } as const;
const SECRETS = ["consumer-secret-SECRET1", "passkey-passkey-SECRET2", "bank-api-key-SECRET3", "bank-signing-secret-SECRET4"];

let mpesaToken = "";
let bankToken = "";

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

const post = (provider: string, token: string, kind: string, body: unknown, headers: Record<string, string> = {}) =>
  receiveCallback(env.t.app, { provider, token, kind, rawBody: typeof body === "string" ? body : JSON.stringify(body), headers });
const inbox = (organizationId: string = env.orgA) => env.rows<{ id: string; kind: string; dedupe_key: string }>(sql`select id, kind, dedupe_key from payments.callback_inbox where organization_id = ${organizationId} order by received_at`);
const queued = () => env.rows<{ status: string }>(sql`select status from kernel.job where type = 'payments.process_callback' and organization_id = ${env.orgA}`);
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

describe("credentials (P-11, NF-04)", () => {
  it("are saved encrypted, versioned and audited, and only masks ever come back", async () => {
    const first = await env.admin.payments.credentials.set({ provider: "mpesa", credentials: MPESA, expectedVersion: 0, reason: "Go live" });
    expect(first.version).toBe(1);
    expect(first.callbackToken).toMatch(new RegExp(`^${env.orgA}\\.[\\w-]{20,}$`));
    mpesaToken = first.callbackToken!;
    expect(first.masked.consumerSecret).toBe("••••RET1");

    const bank = await env.admin.payments.credentials.set({ provider: "bank", credentials: BANK, expectedVersion: 0, reason: "" });
    bankToken = bank.callbackToken!;

    const listed = await env.admin.payments.credentials.list();
    const history = await env.admin.payments.credentials.history({ provider: "mpesa" });
    // The callback token is shown once, in the save's own result; nothing else carries it.
    const everything = JSON.stringify([first.masked, bank.masked, listed, history]);
    for (const secret of SECRETS) expect(everything).not.toContain(secret);
    expect(listed.find((c) => c.provider === "mpesa")).toMatchObject({ configured: true, enabled: true, version: 1 });
    expect(listed.find((c) => c.provider === "card")).toMatchObject({ configured: false, version: 0 });
    expect(everything).not.toContain(mpesaToken.split(".")[1]!);

    // At rest: ciphertext only. In the audit log: masks only.
    const rows = await env.rows<{ ciphertext: string; masked: unknown }>(sql`select ciphertext, masked from payments.provider_credential where organization_id = ${env.orgA}`);
    expect(rows).toHaveLength(2);
    for (const row of rows) for (const secret of SECRETS) expect(JSON.stringify(row)).not.toContain(secret);
    const audit = JSON.stringify(await env.rows(sql`select action, before, after from kernel.audit_log where organization_id = ${env.orgA} and action like 'payments.credentials%'`));
    expect(audit).toContain("payments.credentials_set");
    for (const secret of SECRETS) expect(audit).not.toContain(secret);
  });

  it("a second save is version 2, does not reveal the callback token again, and a stale editor conflicts", async () => {
    const second = await env.admin.payments.credentials.set({ provider: "mpesa", credentials: { ...MPESA, validationEnabled: true }, expectedVersion: 1, reason: "Rotate passkey" });
    expect(second).toMatchObject({ version: 2, callbackToken: null });
    await expectCode(env.admin.payments.credentials.set({ provider: "mpesa", credentials: MPESA, expectedVersion: 1, reason: "" }), "CONFLICT");
    expect((await env.admin.payments.credentials.history({ provider: "mpesa" })).map((h) => h.version)).toEqual([2, 1]);
    // The same callback URL keeps working across versions.
    const loaded = await withTenant(env.t.app, env.orgA, (tx) => loadCredentials(tx, env.orgA, "mpesa"));
    expect(loaded).toMatchObject({ version: 2, credentials: { consumerSecret: MPESA.consumerSecret } });
    expect(mpesaToken).toBe(`${env.orgA}.${loaded!.callbackSecret}`);
  });

  it("need payments:configure, valid fields and a licensed module", async () => {
    await expectCode(env.accountant().payments.credentials.list(), "FORBIDDEN");
    await expectCode(env.cashier().payments.credentials.set({ provider: "mpesa", credentials: MPESA, expectedVersion: 2, reason: "" }), "FORBIDDEN");
    await expectCode(env.admin.payments.credentials.set({ provider: "card", credentials: { baseUrl: "http://insecure.test" }, expectedVersion: 0, reason: "" }), "BAD_REQUEST", /baseUrl/);
    await expectCode(env.bare().payments.credentials.list(), "NOT_FOUND");
  });

  it("belong to one organization: B sees none and a copied ciphertext does not open", async () => {
    expect((await env.outsider().payments.credentials.list()).every((c) => !c.configured)).toBe(true);
    await env.t.admin.execute(sql`insert into payments.provider_credential (organization_id, provider, version, ciphertext, masked)
      select ${env.orgB}, provider, version, ciphertext, masked from payments.provider_credential where organization_id = ${env.orgA} and provider = 'bank' and version = 1`);
    await expect(withTenant(env.t.app, env.orgB, (tx) => loadCredentials(tx, env.orgB, "bank"))).rejects.toThrow("cannot be opened");
    // A's callback secret on B's URL gets nothing in; the copied row cannot be read as B's (a fault of ours, 503: the provider retries).
    const stolen = `${env.orgB}.${bankToken.split(".")[1]}`;
    expect((await post("bank", stolen, "events", {})).status).toBe(503);
    expect(await inbox(env.orgB)).toHaveLength(0);
    expect(await withTenant(env.t.app, env.orgA, (tx) => tx.execute(sql`select 1 from payments.provider_credential where organization_id = ${env.orgB}`))).toHaveLength(0);
    await env.t.admin.execute(sql`delete from payments.provider_credential where organization_id = ${env.orgB}`).catch(() => undefined);
  });
});

describe("callbacks (NF-20)", () => {
  const confirmation = (account: string, id: string, extra: Record<string, unknown> = {}) => ({
    TransactionType: "Pay Bill", TransID: id, TransTime: "20261111120000", TransAmount: "500.00", BusinessShortCode: "174379", BillRefNumber: account, MSISDN: "254700000001", FirstName: "Jane", ...extra,
  });

  it("refuse a wrong secret, an unknown organization, provider or kind, and store nothing", async () => {
    const body = confirmation("X", "TX0");
    const before = (await inbox()).length;
    expect((await post("mpesa", `${env.orgA}.wrong-secret`, "confirmation", body)).status).toBe(401);
    expect((await post("mpesa", `${randomUUID()}.${mpesaToken.split(".")[1]}`, "confirmation", body)).status).toBe(401);
    expect((await post("mpesa", "not-a-token", "confirmation", body)).status).toBe(401);
    expect((await post("mpesa", mpesaToken, "nonsense", body)).status).toBe(404);
    expect((await post("paypal", mpesaToken, "confirmation", body)).status).toBe(404);
    expect((await inbox()).length).toBe(before);
  });

  it("refuse a disabled provider and an unlicensed organization", async () => {
    await env.admin.payments.credentials.setEnabled({ provider: "mpesa", enabled: false, reason: "Maintenance" });
    expect((await post("mpesa", mpesaToken, "confirmation", confirmation("X", "TX1"))).status).toBe(401);
    await env.admin.payments.credentials.setEnabled({ provider: "mpesa", enabled: true, reason: "Back" });
    await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "billing"]);
    expect((await post("mpesa", mpesaToken, "confirmation", confirmation("X", "TX2"))).status).toBe(401);
    await setEntitlements(env.t.app, env.orgA, [...MODULES]);
    expect(await inbox()).toHaveLength(0);
  });

  it("answer M-Pesa validation by account number when the organization enabled it", async () => {
    const a = await account();
    const ok = await post("mpesa", mpesaToken, "validation", confirmation(a.number, "V1"));
    const bad = await post("mpesa", mpesaToken, "validation", confirmation("NO-SUCH-ACCOUNT", "V2"));
    const none = await post("mpesa", mpesaToken, "validation", confirmation("", "V3"));
    expect(ok).toEqual({ status: 200, body: { ResultCode: "0", ResultDesc: "Accepted" } });
    expect(bad.body).toEqual({ ResultCode: "C2B00012", ResultDesc: "Rejected" });
    expect(none.body).toEqual({ ResultCode: "C2B00012", ResultDesc: "Rejected" });
    expect(await inbox()).toHaveLength(0); // validation is a question, not a payment

    const current = await env.admin.payments.credentials.list();
    await env.admin.payments.credentials.set({ provider: "mpesa", credentials: { ...MPESA, validationEnabled: false }, expectedVersion: current.find((c) => c.provider === "mpesa")!.version, reason: "Off" });
    expect((await post("mpesa", mpesaToken, "validation", confirmation("NO-SUCH-ACCOUNT", "V4"))).body).toEqual({ ResultCode: "0", ResultDesc: "Accepted" });
  });

  it("store the raw body once, queue one job, and process it into a payment", async () => {
    const a = await account();
    const raw = JSON.stringify(confirmation(a.number, "RK1AAA"));
    const first = await post("mpesa", mpesaToken, "confirmation", raw);
    expect(first).toEqual({ status: 200, body: { ResultCode: 0, ResultDesc: "Accepted" } });
    // The provider retries, once byte for byte and once reformatted: still one row, one job.
    await post("mpesa", mpesaToken, "confirmation", raw);
    await post("mpesa", mpesaToken, "confirmation", `${raw}\n`);

    const rows = await inbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "confirmation", dedupe_key: "c2b:RK1AAA" });
    expect((await env.rows<{ raw_body: string }>(sql`select raw_body from payments.callback_inbox`))[0]!.raw_body).toBe(raw);
    expect(await queued()).toHaveLength(1);
    expect(await env.rows(sql`select 1 from payments.payment_event`)).toHaveLength(0); // the handler posted nothing

    await runAll();
    expect(await stateOf("RK1AAA")).toBe("allocated");
    const [event] = await env.rows<{ amount: string; channel: string; currency: string; account_reference: string }>(sql`select amount::text, channel, currency, account_reference from payments.payment_event where provider_reference = 'RK1AAA'`);
    expect(event).toMatchObject({ amount: "50000", channel: "mpesa_c2b", currency: "KES", account_reference: a.number });
    expect(await env.rows(sql`select 1 from payments.callback_result where outcome = 'processed'`)).toHaveLength(1);

    // A later duplicate callback with another id for the same TransID is stored by the provider's key: nothing new.
    await post("mpesa", mpesaToken, "confirmation", raw);
    await runAll();
    expect(await env.rows(sql`select 1 from payments.payment_event where provider_reference = 'RK1AAA'`)).toHaveLength(1);
  });

  it("an unknown account number lands unmatched in suspense, not lost", async () => {
    await post("mpesa", mpesaToken, "confirmation", confirmation("GHOST-1", "RK2BBB"));
    await runAll();
    expect(await stateOf("RK2BBB")).toBe("unmatched");
  });

  it("verify a bank signature before storing", async () => {
    const notice = JSON.stringify({ eventId: "b1", reference: "FT100", amount: "100.00", status: "completed", timestamp: "2026-11-11T08:00:00Z", accountReference: "GHOST-2" });
    const before = (await inbox()).length;
    expect((await post("bank", bankToken, "events", notice)).status).toBe(401);
    expect((await post("bank", bankToken, "events", notice, { "X-Signature": hmacHex("not-the-secret-0123456789", notice) })).status).toBe(401);
    expect((await inbox()).length).toBe(before);
    expect((await post("bank", bankToken, "events", notice, { "X-Signature": hmacHex(BANK.signingSecret, notice) })).status).toBe(200);
    expect((await inbox()).length).toBe(before + 1);
    await runAll();
    expect(await stateOf("FT100")).toBe("unmatched");
  });

  it("a callback that cannot be processed retries, then becomes a visible exception", async () => {
    const notice = JSON.stringify({ eventId: "b2", reference: "FT200", amount: "not-money", status: "completed", timestamp: "2026-11-11T08:00:00Z" });
    expect((await post("bank", bankToken, "events", notice, { "x-signature": hmacHex(BANK.signingSecret, notice) })).status).toBe(200);
    await runAll();
    const failed = await env.rows<{ status: string; last_error: string; attempts: number }>(sql`select status, last_error, attempts from kernel.job where type = 'payments.process_callback' and status = 'failed'`);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ attempts: 6 });
    const exceptions = await env.admin.exceptions.list();
    expect(exceptions.find((e) => e.type === "JOB_FAILURE" && e.title === "Payment callback failed")).toMatchObject({ source: "payments" });
    expect(await env.rows(sql`select 1 from payments.payment_event where provider_reference = 'FT200'`)).toHaveLength(0);
  });
});

describe("STK push (P-01)", () => {
  const stkBody = (checkout: string, code: number) => ({
    Body: { stkCallback: { MerchantRequestID: "m", CheckoutRequestID: checkout, ResultCode: code, ResultDesc: code ? "Request cancelled by user" : "The service request is processed successfully.", ...(code ? {} : { CallbackMetadata: { Item: [{ Name: "Amount", Value: 100 }, { Name: "MpesaReceiptNumber", Value: "NLJ7RT61SV" }, { Name: "PhoneNumber", Value: 254708374149 }] } }) } },
  });
  function fakeDaraja(checkout: string, calls: HttpRequest[] = []) {
    setHttp(async (request) => {
      calls.push(request);
      if (request.url.includes("/oauth/")) return { status: 200, json: { access_token: "tok" } };
      return { status: 200, json: { ResponseCode: "0", CheckoutRequestID: checkout, MerchantRequestID: "m" } };
    });
    return calls;
  }

  it("records a pending payment, then the callback completes and posts it", async () => {
    const a = await account();
    const calls = fakeDaraja("ws_CO_OK");
    const started = await env.cashier().payments.initiateStk({ accountReference: a.number, phone: "0708374149", amount: 10_000n });
    expect(started).toMatchObject({ outcome: "recorded", state: "pending" });
    expect(calls.at(-1)!.body).toMatchObject({ PhoneNumber: "254708374149", Amount: 100 });
    expect((calls.at(-1)!.body as { CallBackURL: string }).CallBackURL).toBe(`http://localhost:3000/api/payments/mpesa/${mpesaToken}/stk`);
    expect(await stateOf("ws_CO_OK")).toBe("pending");

    expect((await post("mpesa", mpesaToken, "stk", stkBody("ws_CO_OK", 0))).status).toBe(200);
    await post("mpesa", mpesaToken, "stk", stkBody("ws_CO_OK", 0)); // Safaricom retries
    await runAll();
    expect(await stateOf("ws_CO_OK")).toBe("allocated");
    expect(await env.rows(sql`select 1 from payments.payment_event where provider_reference = 'ws_CO_OK'`)).toHaveLength(1);
    expect(await env.rows(sql`select 1 from payments.callback_inbox where dedupe_key = 'stk:ws_CO_OK'`)).toHaveLength(1);
  });

  it("a cancelled push becomes failed", async () => {
    const a = await account();
    fakeDaraja("ws_CO_NO");
    await env.cashier().payments.initiateStk({ accountReference: a.number, phone: "254708374149", amount: 20_000n });
    await post("mpesa", mpesaToken, "stk", stkBody("ws_CO_NO", 1032));
    await runAll();
    expect(await stateOf("ws_CO_NO")).toBe("failed");
  });

  it("records nothing when M-Pesa refuses, and refuses what it cannot send", async () => {
    const a = await account();
    setHttp(async (r) => (r.url.includes("/oauth/") ? { status: 200, json: { access_token: "t" } } : { status: 200, json: { ResponseCode: "1", errorMessage: "Insufficient" } }));
    await expectCode(env.cashier().payments.initiateStk({ accountReference: a.number, phone: "254708374149", amount: 10_000n }), "BAD_GATEWAY", /Insufficient/);
    await expectCode(env.cashier().payments.initiateStk({ accountReference: "NO-SUCH", phone: "254708374149", amount: 10_000n }), "NOT_FOUND");
    await expectCode(env.clerk().payments.initiateStk({ accountReference: a.number, phone: "254708374149", amount: 10_000n }), "FORBIDDEN");
    expect(await env.rows(sql`select 1 from payments.payment_event where organization_id = ${env.orgA} and channel = 'mpesa_stk' and payload::text like '%CheckoutRequestID%'`)).toHaveLength(0);
  });
});
