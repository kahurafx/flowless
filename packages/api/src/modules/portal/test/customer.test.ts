import { withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { activationConfigSchema } from "@flowless/shared-types";
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import superjson from "superjson";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

process.env.PAYMENT_CREDENTIALS_KEY = randomBytes(32).toString("base64");

import { systemEnv } from "../../../kernel/action-env";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { createCaller } from "../../../root";
import { addMember, callerFor, type Member } from "../../../test-support";
import { activationSetting } from "../../accounts";
import { ingestPayment, setHttp } from "../../payments";
import { newSessionToken } from "../secrets";

/*
 * P3: the customer portal's bills, statements, payments, paying and claiming (U-04, B-11, B-17, P-01, P-07, P-10, NF-31, NF-42).
 * Customers get a portal session directly in the database here (sign-in has its own tests in portal.test.ts).
 */

let t: TestDatabase;
let owner: Member;
const A = tenants.a.id;
const ALL = ["accounts", "tariffs", "billing", "payments", "portal"] as const;
const staff = () => callerFor(t, owner);
const asCustomer = (token: string, ip: string | null = null) => createCaller({ db: t.app, session: null, customerToken: token, clientIp: ip });
const code = (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code ?? "ERROR");
const rows = <T = Record<string, unknown>>(query: ReturnType<typeof sql>) => t.admin.execute(query) as unknown as Promise<T[]>;

const BANDS = [
  { from: 0, to: 6, rate: 8250n },
  { from: 6, to: 20, rate: 9600n },
  { from: 20, to: null, rate: 11000n },
];
let categoryId: string;
let invoiceTypeId: string;
let zone: string;
let phoneN = 0;
const freshPhone = () => {
  const typed = `0750${String(100_000 + ++phoneN)}`;
  return { typed, msisdn: `254${typed.slice(1)}` };
};

interface Person {
  customerId: string;
  accountId: string;
  number: string;
  phone: { typed: string; msisdn: string };
}

async function person(name: string, phone = freshPhone()): Promise<Person> {
  const c = await staff().accounts.customers.create({ type: "person", name, contacts: [{ channel: "phone", value: phone.typed, isPrimary: true }] });
  const a = await staff().accounts.create({ customerId: c.id });
  await staff().accounts.activate({ accountId: a.id, reason: "Test" });
  await staff().accounts.servicePoints.create({ accountId: a.id, address: "Plot 1", location: { lat: -1.2, lng: 36.9 }, zoneId: zone, connectionStatus: "CONNECTED" });
  // The account was opened long ago (billing in 2025 falls in the first holder's time).
  await t.admin.execute(sql`update accounts.account_holder set valid_from = '2025-01-01' where account_id = ${a.id}`);
  return { customerId: c.id, accountId: a.id, number: a.number, phone };
}

async function extraAccount(customerId: string) {
  const a = await staff().accounts.create({ customerId });
  await staff().accounts.activate({ accountId: a.id, reason: "Test" });
  await staff().accounts.servicePoints.create({ accountId: a.id, address: "Plot 2", location: { lat: -1.3, lng: 36.9 }, zoneId: zone, connectionStatus: "CONNECTED" });
  await t.admin.execute(sql`update accounts.account_holder set valid_from = '2025-01-01' where account_id = ${a.id}`);
  return { accountId: a.id, number: a.number };
}

let keyN = 0;
/** A usage invoice for a month of 2025 (units = dial - the dial before). */
async function bill(accountId: string, period: string, history: [string, number][], dial: number) {
  return staff().billing.invoices.issueUsage({
    idempotencyKey: `portal-test-${++keyN}`,
    accountId,
    categoryId,
    invoiceTypeId,
    period,
    reading: { dial },
    readings: history.map(([p, d]) => ({ period: p, kind: "actual" as const, dial: d })),
  });
}

/** A portal session for an identity. `viaPhone` links by phone match (the customers must hold that phone); otherwise by a claim-code link. */
async function session(customerIds: string[], options: { phone?: string; viaPhone?: boolean } = {}) {
  const identity = randomUUID();
  const phone = options.phone ?? freshPhone().msisdn;
  const { token, hash } = newSessionToken(A);
  await t.admin.execute(sql`insert into portal.customer_identity (id, organization_id, phone, verified_at) values (${identity}, ${A}, ${phone}, now())`);
  for (const c of customerIds) {
    if (options.viaPhone) await t.admin.execute(sql`insert into portal.identity_customer (organization_id, identity_id, customer_id, via) values (${A}, ${identity}, ${c}, 'phone_match')`);
    else await t.admin.execute(sql`insert into portal.identity_customer (organization_id, identity_id, customer_id, via, claim_code_id) values (${A}, ${identity}, ${c}, 'claim_code', ${randomUUID()})`);
  }
  await t.admin.execute(sql`insert into portal.portal_session (organization_id, identity_id, token_hash, expires_at) values (${A}, ${identity}, ${hash}, now() + interval '1 day')`);
  return { token, identity, phone };
}

let paymentN = 0;
/** A payment arrives (any channel), through Payments' published entry. */
async function payment(accountNumber: string | null, amount: bigint, reference = `PAY${++paymentN}X${randomUUID().slice(0, 5).toUpperCase()}`) {
  const result = await withTenant(t.app, A, (tx) =>
    ingestPayment(systemEnv(tx, A), { channel: "mpesa_c2b", providerReference: reference, amount, currency: "KES", accountReference: accountNumber, payerPhone: "254700000001", payerName: "Payer", payload: {}, state: "received" }),
  );
  return { ...result, reference };
}

const MPESA = { environment: "sandbox", shortcode: "174379", shortcodeType: "paybill", consumerKey: "consumer-key-ABCDEFGH", consumerSecret: "consumer-secret-SECRET1", passkey: "passkey-passkey-SECRET2", validationEnabled: true, currency: "KES" } as const;
let pushes: { url: string; body?: unknown }[] = [];
let checkoutN = 0;
function fakeDaraja() {
  pushes = [];
  setHttp(async (request) => {
    if (request.url.includes("/oauth/")) return { status: 200, json: { access_token: "tok" } };
    pushes.push(request);
    return { status: 200, json: { ResponseCode: "0", CheckoutRequestID: `ws_CO_PORTAL_${++checkoutN}`, MerchantRequestID: "m" } };
  });
}
async function setSetting(key: string, patch: Record<string, unknown>) {
  const history = await staff().config.history({ key });
  const current = (await staff().config.list()).find((s: { key: string }) => s.key === key) as { value: Record<string, unknown> } | undefined;
  await staff().config.set({ key, value: { ...(current?.value ?? {}), ...patch }, expectedVersion: history.length });
}

let alice: Person;
let bob: Person;
let aliceToken: string;
let bobToken: string;

beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, A, "owner");
  await setEntitlements(t.app, A, [...ALL]);
  const c = staff();
  const scheme = await c.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" });
  zone = (await c.hierarchy.createArea({ level: "zone", code: "Z1", name: "Zone 1", parentId: scheme.id })).id;
  const current = (await c.config.list()).find((s: { key: string }) => s.key === activationSetting.key)!;
  await c.config.set({
    key: activationSetting.key,
    value: activationConfigSchema.parse({ gates: { payment_threshold: { enabled: false }, meter_installed: { enabled: false }, initial_reading: { enabled: false } } }),
    expectedVersion: current.version,
  });
  const tariff = await c.tariffs.create({ name: "Domestic", type: "increasing_block", content: { type: "increasing_block", bands: BANDS } });
  await c.tariffs.addVersion({ tariffId: tariff.id, content: { type: "increasing_block", bands: BANDS }, effectiveFrom: "2020-01-01" });
  const standing = await c.tariffs.chargeItems.create({ code: "standing", name: "Standing charge", type: "recurring", amount: 15_000n });
  await c.tariffs.chargeItems.addAmountVersion({ chargeItemId: standing.id, amount: 15_000n, effectiveFrom: "2020-01-01" });
  const category = await c.tariffs.categories.create({ code: "domestic", name: "Domestic" });
  await c.tariffs.categories.assignTariff({ categoryId: category.id, tariffId: tariff.id, standingChargeItemId: standing.id, effectiveFrom: "2020-01-01" });
  categoryId = category.id;
  invoiceTypeId = (await c.tariffs.invoiceTypes.create({ code: "water_bill", name: "Water bill", appliesTo: "account", numbering: { prefix: "INV-", width: 6, start: 1 } })).id;
  await c.payments.credentials.set({ provider: "mpesa", credentials: MPESA, expectedVersion: 0, reason: "Test" });

  alice = await person("Alice Wanjiru");
  bob = await person("Bob Otieno");
  await bill(alice.accountId, "2025-02", [["2025-01", 100]], 110);
  await bill(alice.accountId, "2025-03", [["2025-01", 100], ["2025-02", 110]], 125);
  await bill(bob.accountId, "2025-02", [["2025-01", 50]], 58);
  aliceToken = (await session([alice.customerId])).token;
  bobToken = (await session([bob.customerId])).token;
});
afterAll(() => t?.stop());
afterEach(() => setHttp());

describe("bills", () => {
  it("lists the customer's bills with their figures, newest first, and nothing staff-only", async () => {
    const list = await asCustomer(aliceToken).portal.bills.list({});
    expect(list.map((b) => b.status)).toEqual(["unpaid", "unpaid"]);
    expect(list.map((b) => b.periodFrom)).toEqual(["2025-03-01", "2025-02-01"]);
    expect(list[0]).toMatchObject({ kind: "invoice", currency: "KES", legacy: false, accountId: alice.accountId });
    expect(list[0]!.total).toBeGreaterThan(0n);
    expect(list[0]!.outstanding).toBe(list[0]!.total);
    expect(Object.keys(list[0]!).sort()).toEqual(["accountId", "currency", "dueOn", "id", "issuedOn", "kind", "legacy", "number", "outstanding", "periodFrom", "periodTo", "status", "total"]);
  });

  it("gives the bill with its lines and printable data, without internal ids, notes or calculations", async () => {
    const [latest] = await asCustomer(aliceToken).portal.bills.list({});
    const bill = await asCustomer(aliceToken).portal.bills.get({ id: latest!.id });
    expect(bill.lines.length).toBeGreaterThan(0);
    expect(bill.lines.reduce((sum, l) => sum + l.amount, 0n)).toBe(bill.total);
    expect(Object.keys(bill.lines[0]!).sort()).toEqual(["amount", "description", "position", "rate", "serviceFrom", "serviceTo", "type", "units"]);
    const printable = await asCustomer(aliceToken).portal.bills.print({ id: latest!.id });
    expect(printable.billedTo).toEqual({ name: "Alice Wanjiru", accountNumber: alice.number });
    expect(printable.bill.number).toBe(bill.number);
    expect(JSON.stringify(superjson.serialize(printable).json)).not.toMatch(/tariffVersion|calculation|createdBy|note"/);
  });

  it("never shows or reveals another customer's bill, statement, balance or account", async () => {
    const [bobsBill] = await asCustomer(bobToken).portal.bills.list({});
    expect(await code(asCustomer(aliceToken).portal.bills.get({ id: bobsBill!.id }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(aliceToken).portal.bills.print({ id: bobsBill!.id }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(aliceToken).portal.bills.get({ id: randomUUID() }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(aliceToken).portal.bills.list({ accountId: bob.accountId }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(aliceToken).portal.bills.statement({ accountId: bob.accountId }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(aliceToken).portal.accounts.balance({ accountId: bob.accountId }))).toBe("NOT_FOUND");
    const balances = await asCustomer(aliceToken).portal.accounts.balance();
    expect(balances.map((b) => b.accountId)).toEqual([alice.accountId]);
  });

  it("covers several accounts of one customer and filters by account", async () => {
    const second = await extraAccount(alice.customerId);
    await bill(second.accountId, "2025-02", [["2025-01", 10]], 14);
    const list = await asCustomer(aliceToken).portal.bills.list({});
    expect(new Set(list.map((b) => b.accountId))).toEqual(new Set([alice.accountId, second.accountId]));
    expect((await asCustomer(aliceToken).portal.bills.list({ accountId: second.accountId })).every((b) => b.accountId === second.accountId)).toBe(true);
    expect((await asCustomer(aliceToken).portal.accounts.balance()).map((b) => b.accountNumber).sort()).toEqual([alice.number, second.number].sort());
  });

  it("speaks for two customers who share a phone (phone match), and drops one when its phone changes", async () => {
    const shared = freshPhone();
    const one = await person("Shared One", shared);
    const two = await person("Shared Two", shared);
    await bill(one.accountId, "2025-02", [["2025-01", 1]], 3);
    await bill(two.accountId, "2025-02", [["2025-01", 1]], 4);
    const { token } = await session([one.customerId, two.customerId], { phone: shared.msisdn, viaPhone: true });
    expect(new Set((await asCustomer(token).portal.bills.list({})).map((b) => b.accountId))).toEqual(new Set([one.accountId, two.accountId]));
    // A different identity with another phone and a phone-match link stands for nobody.
    const stranger = await session([one.customerId], { viaPhone: true });
    expect(await asCustomer(stranger.token).portal.bills.list({})).toEqual([]);
  });
});

describe("change of name", () => {
  it("shows a former holder their own period only, and a new holder never the previous holder's bills", async () => {
    const former = await person("Former Holder");
    const next = await staff().accounts.customers.create({ type: "person", name: "New Holder", contacts: [{ channel: "phone", value: freshPhone().typed, isPrimary: true }] });
    await bill(former.accountId, "2025-02", [["2025-01", 100]], 112);
    await staff().accounts.changeName({ accountId: former.accountId, customerId: next.id, effectiveDate: "2025-06-15", reason: "Sold" });
    await bill(former.accountId, "2025-07", [["2025-06", 120]], 130);
    const formerToken = (await session([former.customerId])).token;
    const nextToken = (await session([next.id])).token;

    const mine = await asCustomer(formerToken).portal.bills.list({});
    expect(mine.map((b) => b.periodFrom)).toEqual(["2025-02-01"]);
    const theirs = await asCustomer(nextToken).portal.bills.list({});
    expect(theirs.map((b) => b.periodFrom)).toEqual(["2025-07-01"]);
    // The other holder's bill by id is simply not found.
    expect(await code(asCustomer(nextToken).portal.bills.get({ id: mine[0]!.id }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(formerToken).portal.bills.get({ id: theirs[0]!.id }))).toBe("NOT_FOUND");

    // Statements are clipped the same way; each running total is the account's own.
    const formerStatement = await asCustomer(formerToken).portal.bills.statement({ accountId: former.accountId });
    const nextStatement = await asCustomer(nextToken).portal.bills.statement({ accountId: former.accountId });
    expect(formerStatement.items.map((i) => i.documentNumber)).toEqual([mine[0]!.number]);
    expect(nextStatement.items.map((i) => i.documentNumber)).toEqual([theirs[0]!.number]);
    expect(nextStatement.openingBalance).toBe(mine[0]!.total);

    // Dates without a row: a balance only where `from` falls in the viewer's own time.
    const balanceNow = (await staff().billing.balance({ accountId: former.accountId })).balance;
    const after = { accountId: former.accountId, from: "2099-01-01" };
    expect(await asCustomer(formerToken).portal.bills.statement(after)).toMatchObject({ items: [], openingBalance: null, closingBalance: null });
    expect(await asCustomer(nextToken).portal.bills.statement(after)).toMatchObject({ items: [], openingBalance: balanceNow, closingBalance: balanceNow });
    const early = { accountId: former.accountId, from: "2025-03-01", to: "2025-03-02" };
    expect(await asCustomer(formerToken).portal.bills.statement(early)).toMatchObject({ items: [], openingBalance: 0n, closingBalance: 0n });
    expect(await asCustomer(nextToken).portal.bills.statement(early)).toMatchObject({ items: [], openingBalance: null, closingBalance: null });
    expect(await asCustomer(nextToken).portal.bills.statement({ accountId: former.accountId, to: "2025-03-02" })).toMatchObject({ openingBalance: null, closingBalance: null });
    expect(await code(asCustomer(nextToken).portal.bills.statement({ accountId: former.accountId, from: "2025-03-02", to: "2025-03-01" }))).toBe("BAD_REQUEST");

    // Balance: the current holder's is today's; the former holder's is as of the day before the change.
    const nowBalance = (await staff().billing.balance({ accountId: former.accountId })).balance;
    const [nextPosition] = await asCustomer(nextToken).portal.accounts.balance();
    expect(nextPosition).toMatchObject({ current: true, balance: nowBalance });
    const [formerPosition] = await asCustomer(formerToken).portal.accounts.balance();
    expect(formerPosition).toMatchObject({ current: false, asOf: "2025-06-14" });

    // A former holder cannot pay the account any more.
    expect(await code(asCustomer(formerToken).portal.pay.initiate({ accountId: former.accountId, amount: 10_000n, idempotencyKey: "former-key-0001" }))).toBe("NOT_FOUND");
  });
});

describe("statement and balance", () => {
  it("computes the running total from the ledger and agrees with Billing's balance", async () => {
    const p = await person("Statement Person");
    const token = (await session([p.customerId])).token;
    await bill(p.accountId, "2025-02", [["2025-01", 100]], 112);
    await bill(p.accountId, "2025-03", [["2025-01", 100], ["2025-02", 112]], 130);
    await payment(p.number, 5_000n);
    const statement = await asCustomer(token).portal.bills.statement({ accountId: p.accountId });
    expect(statement.items.map((i) => i.type)).toEqual(["invoice", "invoice", "payment"]);
    let running = statement.openingBalance!;
    for (const item of statement.items) {
      running += item.amount;
      expect(item.runningBalance).toBe(running);
    }
    const balance = (await staff().billing.balance({ accountId: p.accountId })).balance;
    expect(statement.closingBalance).toBe(balance);
    expect(statement.items.at(-1)!.amount).toBe(-5_000n);
    expect(statement.items[0]!.label).toMatch(/^Invoice INV-/);
    expect(statement.truncated).toBe(false);

    const [position] = await asCustomer(token).portal.accounts.balance({ accountId: p.accountId });
    expect(position!.balance).toBe(balance);
    expect(position!.dueNow).toBeLessThanOrEqual(balance);
    expect(Object.values(position!.ageing).reduce((a, b) => a + b, 0n)).toBe(balance);
    const bills = await asCustomer(token).portal.bills.list({});
    expect(bills.reduce((sum, b) => sum + b.outstanding, 0n)).toBe(balance);
    expect(bills.map((b) => b.status).sort()).toEqual(["partly_paid", "unpaid"].sort());
  });

  it("collapses a voided bill with its reversal and keeps it out of the list", async () => {
    const p = await person("Voided Person");
    const token = (await session([p.customerId])).token;
    const issued = await bill(p.accountId, "2025-02", [["2025-01", 100]], 112);
    await bill(p.accountId, "2025-03", [["2025-01", 100], ["2025-02", 112]], 118);
    const id = (issued as { document: { id: string } }).document.id;
    await staff().billing.documents.void({ idempotencyKey: "void-portal-1", documentId: id, reason: "Entered in error" });
    const list = await asCustomer(token).portal.bills.list({});
    expect(list.map((b) => b.periodFrom)).toEqual(["2025-03-01"]);
    const statement = await asCustomer(token).portal.bills.statement({ accountId: p.accountId });
    expect(statement.items).toHaveLength(1);
    expect(statement.closingBalance).toBe((await staff().billing.balance({ accountId: p.accountId })).balance);
  });

  it("sends money as bigint over the transformer", async () => {
    const wire = superjson.stringify(await asCustomer(aliceToken).portal.accounts.balance());
    const back = superjson.parse<Awaited<ReturnType<ReturnType<typeof asCustomer>["portal"]["accounts"]["balance"]>>>(wire);
    expect(typeof back[0]!.balance).toBe("bigint");
    expect(typeof back[0]!.ageing["0-30"]).toBe("bigint");
  });
});

describe("payment history", () => {
  it("lists payments with plain states and receipts, and hides suspense and other customers' payments", async () => {
    const p = await person("History Person");
    const other = await person("History Other");
    const token = (await session([p.customerId])).token;
    await bill(p.accountId, "2025-02", [["2025-01", 100]], 112);
    const mine = await payment(p.number, 7_000n);
    await payment(other.number, 9_000n);
    await payment("NO-SUCH-ACCOUNT", 1_000n); // suspense
    const list = await asCustomer(token).portal.payments.list({});
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ amount: 7_000n, currency: "KES", channel: "M-Pesa", status: "received", statusLabel: "Received", reference: mine.reference, accountNumber: p.number });
    expect(list[0]!.receiptNumber).toMatch(/^RCT-/);
    expect(Object.keys(list[0]!)).not.toContain("payerPhone");
    const detail = await asCustomer(token).portal.payments.get({ id: list[0]!.id });
    expect(detail.receipt?.number).toBe(list[0]!.receiptNumber);
    const [theirs] = await asCustomer((await session([other.customerId])).token).portal.payments.list({});
    expect(await code(asCustomer(token).portal.payments.get({ id: theirs!.id }))).toBe("NOT_FOUND");
  });
});

describe("paying by M-Pesa", () => {
  it("starts a push to the signed-in phone, repeats safely, and shows the status to its owner only", async () => {
    const p = await person("Payer One");
    const s = await session([p.customerId]);
    fakeDaraja();
    const input = { accountId: p.accountId, amount: 12_300n, idempotencyKey: "pay-key-000001" };
    const started = await asCustomer(s.token).portal.pay.initiate(input);
    expect(started).toMatchObject({ replayed: false, payment: { amount: 12_300n, status: "in_progress", accountNumber: p.number } });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.body).toMatchObject({ PhoneNumber: s.phone });
    // The same key again: no second prompt.
    const again = await asCustomer(s.token).portal.pay.initiate(input);
    expect(again).toMatchObject({ replayed: true, requestId: started.requestId });
    expect(pushes).toHaveLength(1);
    expect(await code(asCustomer(s.token).portal.pay.initiate({ ...input, amount: 20_000n }))).toBe("CONFLICT");

    const status = await asCustomer(s.token).portal.pay.status({ requestId: started.requestId });
    expect(status.payment).toMatchObject({ status: "in_progress", statusLabel: "Waiting for your approval on the phone" });
    const history = await asCustomer(s.token).portal.payments.list({});
    expect(history.map((h) => h.status)).toEqual(["in_progress"]);
    // Another customer cannot read it, even with the id.
    const intruder = (await session([bob.customerId])).token;
    expect(await code(asCustomer(intruder).portal.pay.status({ requestId: started.requestId }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(intruder).portal.pay.initiate({ accountId: p.accountId, amount: 10_000n, idempotencyKey: "pay-key-000002" }))).toBe("NOT_FOUND");
  });

  it("takes another valid number, refuses a placeholder or a bad one, and keeps the number out of the audit log", async () => {
    const p = await person("Payer Two");
    const s = await session([p.customerId]);
    fakeDaraja();
    await asCustomer(s.token).portal.pay.initiate({ accountId: p.accountId, amount: 10_000n, phone: "0722 333 444", idempotencyKey: "pay-key-000003" });
    expect(pushes.at(-1)!.body).toMatchObject({ PhoneNumber: "254722333444" });
    for (const phone of ["0777777777", "12", "not a number"]) {
      expect(await code(asCustomer(s.token).portal.pay.initiate({ accountId: p.accountId, amount: 10_000n, phone, idempotencyKey: `pay-bad-${phone.length}-0001` }))).toBe("BAD_REQUEST");
    }
    const audit = await rows<{ action: string; after: unknown }>(sql`select action, after from kernel.audit_log where organization_id = ${A} and action in ('portal.pay_initiated')`);
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toMatch(/254722333444|0722/);
  });

  it("holds to the amount limits and the hourly limits from the payments setting", async () => {
    const p = await person("Payer Three");
    const s = await session([p.customerId]);
    fakeDaraja();
    const c = asCustomer(s.token);
    const pay = (n: number, amount = 10_000n) => c.portal.pay.initiate({ accountId: p.accountId, amount, idempotencyKey: `limit-key-${String(n).padStart(6, "0")}` });
    expect(await code(pay(1, 1n))).toBe("BAD_REQUEST");
    expect(await code(pay(2, 999_999_999n))).toBe("BAD_REQUEST");
    await setSetting("payments.portal_pay", { perIdentityPerHour: 2, perAccountPerHour: 50 });
    expect(await code(pay(3))).toBe("OK");
    expect(await code(pay(4))).toBe("OK");
    expect(await code(pay(5))).toBe("TOO_MANY_REQUESTS");
    expect(await code(pay(3))).toBe("OK"); // a repeat of an earlier key is a replay, not a new request
    expect(pushes).toHaveLength(2);
    await setSetting("payments.portal_pay", { perIdentityPerHour: 50, perAccountPerHour: 2 });
    const other = await session([p.customerId]); // another identity of the same customer
    expect(await code(asCustomer(other.token).portal.pay.initiate({ accountId: p.accountId, amount: 10_000n, idempotencyKey: "limit-key-other-1" }))).toBe("TOO_MANY_REQUESTS");
    await setSetting("payments.portal_pay", { perIdentityPerHour: 5, perAccountPerHour: 10 });
  });

  it("answers plainly when the provider fails, and records nothing", async () => {
    const p = await person("Payer Four");
    const s = await session([p.customerId]);
    setHttp(async () => ({ status: 500, json: { errorMessage: "internal secret detail" } }));
    const before = (await rows(sql`select 1 from portal.payment_request`)).length;
    await expect(asCustomer(s.token).portal.pay.initiate({ accountId: p.accountId, amount: 10_000n, idempotencyKey: "fail-key-000001" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.not.stringMatching(/secret|500|Daraja/i) });
    expect((await rows(sql`select 1 from portal.payment_request`)).length).toBe(before);
  });
});

describe("claiming a payment", () => {
  it("applies nothing on a customer's word, answers alike for a code that exists or not, and never touches another customer's payment", async () => {
    const p = await person("Claimer One");
    const victim = await person("Claim Victim");
    const s = await session([p.customerId]);
    const real = await payment(victim.number, 4_000n, "QHX9VICTIM1");
    const c = asCustomer(s.token);
    const unknown = await c.portal.claim.submit({ transactionCode: "NOSUCHCODE9", accountNumber: p.number });
    const someones = await c.portal.claim.submit({ transactionCode: real.reference, accountNumber: p.number });
    expect(unknown).toEqual(someones);
    expect(unknown.outcome).toBe("pending_review");
    // The victim's payment is where it was.
    const [stillThere] = await rows<{ account_id: string }>(sql`select t.account_id from payments.payment_transition t join payments.payment_event e on e.id = t.payment_event_id where e.provider_reference = ${real.reference} order by t.step desc limit 1`);
    expect(stillThere!.account_id).toBe(victim.accountId);
    // An account the customer does not hold is not found, and no claim is recorded for it.
    const before = (await rows(sql`select 1 from payments.payment_claim`)).length;
    expect(await c.portal.claim.submit({ transactionCode: "ANYCODE123", accountNumber: victim.number })).toMatchObject({ outcome: "not_found" });
    expect((await rows(sql`select 1 from payments.payment_claim`)).length).toBe(before);
  });

  it("confirms a payment already on the customer's own account, and repeats return the same claim", async () => {
    const p = await person("Claimer Two");
    const s = await session([p.customerId]);
    const mine = await payment(p.number, 3_000n, "QHX9MINE0001");
    const c = asCustomer(s.token);
    expect(await c.portal.claim.submit({ transactionCode: mine.reference.toLowerCase(), accountNumber: p.number })).toMatchObject({ outcome: "matched" });
    await c.portal.claim.submit({ transactionCode: "LATE12345", accountNumber: p.number });
    await c.portal.claim.submit({ transactionCode: "late12345", accountNumber: p.number });
    expect((await rows(sql`select 1 from payments.payment_claim where transaction_code = 'LATE12345'`)).length).toBe(1);
    const audit = await rows<{ action: string }>(sql`select action from kernel.audit_log where action = 'portal.claim_submitted' and actor_label like ${`%${s.identity}%`}`);
    expect(audit.length).toBeGreaterThanOrEqual(2);
  });

  it("limits attempts per customer and per address so codes cannot be enumerated", async () => {
    const p = await person("Claimer Three");
    const s = await session([p.customerId]);
    await setSetting("portal.security", { limits: { otpPerPhone: 5, otpPerAddress: 30, otpPerOrganization: 500, failuresPerAddress: 20, failuresPerPhone: 15, claimsPerIdentity: 3, claimsPerAddress: 30 } });
    const c = asCustomer(s.token, "10.1.1.1");
    for (const n of [1, 2, 3]) expect(await code(c.portal.claim.submit({ transactionCode: `GUESS000${n}`, accountNumber: p.number }))).toBe("OK");
    expect(await code(c.portal.claim.submit({ transactionCode: "GUESS0004", accountNumber: p.number }))).toBe("TOO_MANY_REQUESTS");
    // Even attempts at an account that is not theirs count.
    const q = await session([p.customerId]);
    await setSetting("portal.security", { limits: { otpPerPhone: 5, otpPerAddress: 30, otpPerOrganization: 500, failuresPerAddress: 20, failuresPerPhone: 15, claimsPerIdentity: 50, claimsPerAddress: 2 } });
    const d = asCustomer(q.token, "10.2.2.2");
    expect(await code(d.portal.claim.submit({ transactionCode: "AAA111", accountNumber: "NOPE" }))).toBe("OK");
    expect(await code(d.portal.claim.submit({ transactionCode: "BBB222", accountNumber: "NOPE" }))).toBe("OK");
    expect(await code(d.portal.claim.submit({ transactionCode: "CCC333", accountNumber: "NOPE" }))).toBe("TOO_MANY_REQUESTS");
  });
});

describe("unlicensed modules", () => {
  it("answers plainly for Billing or Payments being off while the rest of the portal works", async () => {
    await setEntitlements(t.app, A, ["accounts", "tariffs", "payments", "portal"]);
    expect(await code(asCustomer(aliceToken).portal.bills.list({}))).toBe("NOT_FOUND");
    expect(await code(asCustomer(aliceToken).portal.accounts.balance())).toBe("NOT_FOUND");
    expect(await code(asCustomer(aliceToken).portal.payments.list({}))).toBe("OK");
    expect((await asCustomer(aliceToken).portal.me()).accounts.length).toBeGreaterThan(0);
    await setEntitlements(t.app, A, ["accounts", "tariffs", "billing", "portal"]);
    expect(await code(asCustomer(aliceToken).portal.payments.list({}))).toBe("NOT_FOUND");
    expect(await code(asCustomer(aliceToken).portal.pay.initiate({ accountId: alice.accountId, amount: 10_000n, idempotencyKey: "off-key-000001" }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(aliceToken).portal.claim.submit({ transactionCode: "XYZ123", accountNumber: alice.number }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(aliceToken).portal.bills.list({}))).toBe("OK");
    await setEntitlements(t.app, A, ["accounts", "tariffs", "billing", "payments"]);
    expect(await code(asCustomer(aliceToken).portal.bills.list({}))).toBe("NOT_FOUND");
    await setEntitlements(t.app, A, [...ALL]);
  });
});
