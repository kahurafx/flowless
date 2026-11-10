import { withTenant } from "@flowless/db";
import { activationConfigSchema } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { systemEnv } from "../../../kernel/action-env";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { drainOutbox } from "../../../kernel/events";
import { addMember } from "../../../test-support";
import { consumers } from "../../../wiring";
import { activationSetting } from "../../accounts";
import { allocateReceiptNumber, ingestPayment } from "..";
import { expectCode, setupPaymentsEnv, type PaymentsEnv } from "./test-support";

/*
 * P6-3: suspense resolution (P-06), manual receipts and their approvals (P-09), receipt numbers
 * and notification (P-10), on a private database.
 */

let env: PaymentsEnv;
let zone: string;
let otherZone: string;
const MODULES = ["accounts", "tariffs", "billing", "payments"] as const;

beforeAll(async () => {
  env = await setupPaymentsEnv();
  await setEntitlements(env.t.app, env.orgA, [...MODULES]);
  await setEntitlements(env.t.app, env.orgB, [...MODULES]);
  const scheme = await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" });
  zone = (await env.admin.hierarchy.createArea({ level: "zone", code: "Z1", name: "Zone 1", parentId: scheme.id })).id;
  otherZone = (await env.admin.hierarchy.createArea({ level: "zone", code: "Z2", name: "Zone 2", parentId: scheme.id })).id;
  const current = (await env.admin.config.list()).find((s) => s.key === activationSetting.key)!;
  await env.admin.config.set({
    key: activationSetting.key,
    value: activationConfigSchema.parse({ gates: { payment_threshold: { enabled: false }, meter_installed: { enabled: false }, initial_reading: { enabled: false } } }),
    expectedVersion: current.version,
  });
});
afterAll(() => env?.t.stop());

let n = 0;
const ref = () => `RC${(++n).toString().padStart(4, "0")}${randomUUID().slice(0, 4).toUpperCase()}`;
const drain = () => drainOutbox(env.t.app, consumers);

async function account(over: { name?: string; phone?: string } = {}) {
  const customer = await env.admin.accounts.customers.create({
    type: "person",
    name: over.name ?? `Holder ${randomUUID().slice(0, 6)}`,
    contacts: over.phone ? [{ channel: "phone", value: over.phone, kind: "personal", isPrimary: true }] : [],
  });
  const a = await env.admin.accounts.create({ customerId: customer.id });
  await env.admin.accounts.activate({ accountId: a.id, reason: "Test" });
  await env.admin.accounts.servicePoints.create({ accountId: a.id, address: "Plot 1", location: { lat: -1.2, lng: 36.9 }, zoneId: zone, connectionStatus: "CONNECTED" });
  return a;
}

const unmatched = (over: Record<string, unknown> = {}) =>
  withTenant(env.t.app, env.orgA, (tx) =>
    ingestPayment(systemEnv(tx, env.orgA), { channel: "mpesa_c2b", providerReference: ref(), amount: 40_000n, currency: "KES", accountReference: "NOSUCH", ...over }),
  );
const states = async (eventId: string) => (await env.rows<{ to_state: string }>(sql`select to_state from payments.payment_transition where payment_event_id = ${eventId} order by step`)).map((r) => r.to_state);
const receiptFor = async (eventId: string) => (await env.rows<{ number: string; sequence: string }>(sql`select number, sequence::text from payments.payment_receipt where payment_event_id = ${eventId}`))[0];
const balance = async (accountId: string) => (await env.admin.billing.balance({ accountId })).balance;
const manual = (over: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  channel: "cash" as const,
  reference: ref(),
  amount: 20_000n,
  currency: "KES",
  accountNumber: "",
  ...over,
});

describe("suspense resolution (P-06)", () => {
  it("raises an exception with an age, shows candidates and applies nothing by itself", async () => {
    const holder = await account({ name: "Wanjiku Kamau", phone: "0722111222" });
    const item = await unmatched({ payerPhone: "0722111222", payerName: "Wanjiku Kamau" });
    expect(item.state).toBe("unmatched");
    expect(item.candidates.map((c) => c.accountId)).toContain(holder.id);
    expect(await states(item.eventId)).toEqual(["received", "unmatched"]);
    const [ex] = await env.rows<{ type: string; status: string; owner_user_id: string | null }>(sql`select type, status, owner_user_id from kernel.exception where dedupe_key = ${`payments.unmatched:${item.eventId}`}`);
    expect(ex).toMatchObject({ type: "UNMATCHED_PAYMENT", status: "open" });
    const list = await env.cashier().payments.suspense.list({});
    const row = list.find((r) => r.id === item.eventId)!;
    expect(row).toMatchObject({ ageHours: 0, ownerUserId: null });
    expect(row.exceptionId).toBeTruthy();
    expect(row.candidates.map((c) => c.accountId)).toContain(holder.id);
    expect(await balance(holder.id)).toBe(0n);
  });

  it("assigns to an account with a reason: matched then allocated, receipted, audited, exception resolved", async () => {
    const holder = await account();
    const item = await unmatched();
    await expectCode(env.cashier().payments.suspense.assign({ paymentEventId: item.eventId, accountId: holder.id, reason: "  " }), "BAD_REQUEST");
    const done = await env.cashier().payments.suspense.assign({ paymentEventId: item.eventId, accountId: holder.id, reason: "Caller confirmed the number" });
    expect(done.posting).toMatchObject({ posted: true });
    expect(await states(item.eventId)).toEqual(["received", "unmatched", "matched", "allocated"]);
    expect(await balance(holder.id)).toBe(-40_000n);
    expect((await receiptFor(item.eventId))?.number).toMatch(/^RCT-\d{6}$/);
    const [t] = await env.rows<{ reason: string; actor_user_id: string; detail: { resolution: string } }>(sql`select reason, actor_user_id, detail from payments.payment_transition where payment_event_id = ${item.eventId} and to_state = 'matched'`);
    expect(t).toMatchObject({ reason: "Caller confirmed the number", actor_user_id: env.members.cashier.userId, detail: { resolution: "assigned_by_staff" } });
    const audit = await env.rows(sql`select 1 from kernel.audit_log where action = 'payments.suspense_assigned' and subject_id = ${item.eventId}`);
    expect(audit).toHaveLength(1);
    const [ex] = await env.rows<{ status: string }>(sql`select status from kernel.exception where dedupe_key = ${`payments.unmatched:${item.eventId}`}`);
    expect(ex!.status).toBe("resolved");
    await expectCode(env.cashier().payments.suspense.assign({ paymentEventId: item.eventId, accountId: holder.id, reason: "again" }), "CONFLICT");
  });

  it("needs payments:allocate, and a clerk cannot assign", async () => {
    const holder = await account();
    const item = await unmatched();
    await expectCode(env.clerk().payments.suspense.assign({ paymentEventId: item.eventId, accountId: holder.id, reason: "x" }), "FORBIDDEN");
    await expectCode(env.cashier().payments.suspense.reject({ paymentEventId: item.eventId, reason: "x" }), "FORBIDDEN");
  });

  it("refuses an account that does not exist, and a limited member cannot reach it", async () => {
    const item = await unmatched();
    await expectCode(env.cashier().payments.suspense.assign({ paymentEventId: item.eventId, accountId: randomUUID(), reason: "x" }), "NOT_FOUND");
    const limited = await addMember(env.t, env.orgA, "cashier");
    await env.admin.access.setScope({ userId: limited.userId, areaIds: [otherZone], routeIds: [] });
    const holder = await account();
    await expectCode(env.as(limited).payments.suspense.assign({ paymentEventId: item.eventId, accountId: holder.id, reason: "x" }), "NOT_FOUND");
    expect(await states(item.eventId)).toEqual(["received", "unmatched"]);
  });

  it("rejects with a reason: reversed, nothing posted, exception resolved", async () => {
    const item = await unmatched();
    const out = await env.accountant().payments.suspense.reject({ paymentEventId: item.eventId, reason: "Sent to the wrong paybill" });
    expect(out.state).toBe("reversed");
    expect(await states(item.eventId)).toEqual(["received", "unmatched", "reversed"]);
    expect(await receiptFor(item.eventId)).toBeUndefined();
    const [ex] = await env.rows<{ status: string }>(sql`select status from kernel.exception where dedupe_key = ${`payments.unmatched:${item.eventId}`}`);
    expect(ex!.status).toBe("resolved");
  });
});

describe("receipt numbers and notification (P-10)", () => {
  it("numbers receipts uniquely and in sequence, one per payment, even when posting repeats", async () => {
    const a = await account();
    const results = await Promise.all(Array.from({ length: 5 }, () => withTenant(env.t.app, env.orgA, (tx) => ingestPayment(systemEnv(tx, env.orgA), { channel: "bank", providerReference: ref(), amount: 1_000n, currency: "KES", accountReference: a.number }))));
    const numbers = (await Promise.all(results.map((r) => receiptFor(r.eventId)))).map((r) => Number(r!.sequence)).sort((x, y) => x - y);
    expect(new Set(numbers).size).toBe(5);
    expect(numbers[4]! - numbers[0]!).toBe(4);
    const first = results[0]!;
    await env.accountant().payments.retryPosting({ paymentEventId: first.eventId });
    expect(await env.rows(sql`select 1 from payments.payment_receipt where payment_event_id = ${first.eventId}`)).toHaveLength(1);
  });

  it("gives a rolled-back number back and follows the configured format", async () => {
    const before = await withTenant(env.t.app, env.orgA, (tx) => allocateReceiptNumber(tx, env.orgA));
    await withTenant(env.t.app, env.orgA, async (tx) => {
      await allocateReceiptNumber(tx, env.orgA);
      throw new Error("rollback");
    }).catch(() => undefined);
    const after = await withTenant(env.t.app, env.orgA, (tx) => allocateReceiptNumber(tx, env.orgA));
    expect(after.sequence).toBe(before.sequence + 1);
    const current = (await env.admin.config.list()).find((s) => s.key === "payments.receipts")!;
    await env.admin.config.set({ key: "payments.receipts", value: { prefix: "R/", width: 4, start: 1 }, expectedVersion: current.version });
    const formatted = await withTenant(env.t.app, env.orgA, (tx) => allocateReceiptNumber(tx, env.orgA));
    expect(formatted.number).toBe(`R/${String(formatted.sequence).padStart(4, "0")}`);
    await env.admin.config.set({ key: "payments.receipts", value: { prefix: "RCT-", width: 6, start: 1 }, expectedVersion: current.version + 1 });
  });

  it("numbers are per organization and the receipt row is append-only", async () => {
    const [row] = await env.rows<{ id: string }>(sql`select id from payments.payment_receipt limit 1`);
    await expect(withTenant(env.t.app, env.orgA, (tx) => tx.execute(sql`update payments.payment_receipt set number = 'X' where id = ${row!.id}`))).rejects.toBeDefined();
    await expect(withTenant(env.t.app, env.orgA, (tx) => tx.execute(sql`delete from payments.payment_receipt where id = ${row!.id}`))).rejects.toBeDefined();
    const other = await withTenant(env.t.app, env.orgB, (tx) => allocateReceiptNumber(tx, env.orgB));
    expect(other.sequence).toBe(1);
  });

  it("publishes receipt_issued and notifies the payer through the kernel (skipped without Communications)", async () => {
    const a = await account();
    const r = await withTenant(env.t.app, env.orgA, (tx) => ingestPayment(systemEnv(tx, env.orgA), { channel: "bank", providerReference: ref(), amount: 2_500n, currency: "KES", accountReference: a.number, payerPhone: "254722000111" }));
    const receipt = await receiptFor(r.eventId);
    const events = await env.events(env.orgA, "payments.receipt_issued");
    expect(events.find((e) => e.paymentEventId === r.eventId)).toMatchObject({ number: receipt!.number, amount: "2500", accountId: a.id });
    // Communications is not licensed, so no notification.requested is queued and nothing fails.
    expect((await env.events(env.orgA, "notification.requested")).filter((e) => (e.data as { reference?: string }).reference)).toHaveLength(0);
    await setEntitlements(env.t.app, env.orgA, [...MODULES, "communications"]);
    const r2 = await withTenant(env.t.app, env.orgA, (tx) => ingestPayment(systemEnv(tx, env.orgA), { channel: "bank", providerReference: ref(), amount: 2_600n, currency: "KES", accountReference: a.number, payerPhone: "254722000111" }));
    await setEntitlements(env.t.app, env.orgA, [...MODULES]);
    const queued = await env.events(env.orgA, "notification.requested");
    expect(queued.find((e) => (e.data as { reference?: string }).reference && e.dedupeKey === `receipt:${r2.eventId}`)).toMatchObject({ channel: "sms", template: "payments.receipt", topic: "payments.receipt" });
  });
});

describe("manual receipts (P-09)", () => {
  it("requires channel and reference, and rejects a provider channel", async () => {
    const a = await account();
    await expectCode(env.cashier().payments.receipts.record(manual({ accountNumber: a.number, reference: "" }) as never), "BAD_REQUEST");
    await expectCode(env.cashier().payments.receipts.record(manual({ accountNumber: a.number, channel: "mpesa_c2b" }) as never), "BAD_REQUEST");
    await expectCode(env.cashier().payments.receipts.record({ ...manual({ accountNumber: a.number }), channel: undefined } as never), "BAD_REQUEST");
    await expectCode(env.clerk().payments.receipts.record(manual({ accountNumber: a.number }) as never), "FORBIDDEN");
  });

  it("records a small receipt at once through ingestPayment, receipted, and a retry with the same id replays", async () => {
    const a = await account();
    const input = manual({ accountNumber: a.number, channel: "cheque", amount: 75_000n });
    const done = await env.cashier().payments.receipts.record(input as never);
    expect(done).toMatchObject({ status: "recorded", replayed: false });
    if (done.status !== "recorded") throw new Error("not recorded");
    expect(done.result).toMatchObject({ state: "allocated", accountId: a.id });
    expect(await balance(a.id)).toBe(-75_000n);
    expect(await receiptFor(done.eventId)).toBeDefined();
    const [event] = await env.rows<{ channel: string; payload: { manual: { idempotencyId: string } } }>(sql`select channel, payload from payments.payment_event where id = ${done.eventId}`);
    expect(event).toMatchObject({ channel: "cheque", payload: { manual: { idempotencyId: input.id } } });
    const again = await env.cashier().payments.receipts.record(input as never);
    expect(again).toMatchObject({ status: "recorded", replayed: true, eventId: done.eventId });
    expect(await balance(a.id)).toBe(-75_000n);
    await drain();
    expect(await env.rows(sql`select 1 from payments.payment_event where provider_reference = ${input.reference}`)).toHaveLength(1);
    // The same reference under another id is refused, not posted twice.
    await expectCode(env.cashier().payments.receipts.record({ ...input, id: randomUUID() } as never), "CONFLICT");
  });

  it("an unknown account number goes to suspense", async () => {
    const done = await env.cashier().payments.receipts.record(manual({ accountNumber: "NOSUCH1" }) as never);
    if (done.status !== "recorded") throw new Error("not recorded");
    expect(done.result).toMatchObject({ state: "unmatched" });
  });

  it("a large receipt waits for approval, is recorded when approved (not by the cashier), and only once", async () => {
    const a = await account();
    const input = manual({ accountNumber: a.number, amount: 25_000_000n, channel: "bulk" });
    const asked = await env.cashier().payments.receipts.record(input as never);
    expect(asked.status).toBe("pending_approval");
    if (asked.status !== "pending_approval") throw new Error("not pending");
    expect(await env.rows(sql`select 1 from payments.payment_event where provider_reference = ${input.reference}`)).toHaveLength(0);
    await expectCode(env.cashier().payments.receipts.record(input as never), "CONFLICT");
    await expectCode(env.cashier().approvals.approve({ id: asked.approvalId }), "FORBIDDEN");
    await env.accountant().approvals.approve({ id: asked.approvalId });
    await drain();
    const [event] = await env.rows<{ id: string }>(sql`select id from payments.payment_event where provider_reference = ${input.reference}`);
    expect(await states(event!.id)).toEqual(["received", "matched", "allocated"]);
    expect(await balance(a.id)).toBe(-25_000_000n);
    await drain();
    expect(await env.rows(sql`select 1 from payments.payment_event where provider_reference = ${input.reference}`)).toHaveLength(1);
    expect(await receiptFor(event!.id)).toBeDefined();
  });

  it("a rejected large receipt records nothing", async () => {
    const a = await account();
    const input = manual({ accountNumber: a.number, amount: 30_000_000n });
    const asked = await env.cashier().payments.receipts.record(input as never);
    if (asked.status !== "pending_approval") throw new Error("not pending");
    await env.accountant().approvals.reject({ id: asked.approvalId, note: "Not seen" });
    await drain();
    expect(await env.rows(sql`select 1 from payments.payment_event where provider_reference = ${input.reference}`)).toHaveLength(0);
  });

  it("the threshold is configuration: lowering it makes a small receipt wait", async () => {
    const a = await account();
    const key = "approvals.payments.manual_receipt";
    const current = (await env.admin.config.list()).find((s) => s.key === key)!;
    await env.admin.config.set({ key, value: { levels: [{ label: "Accountant", permission: "payments:reverse", minAmount: "1000" }], slaHours: 24 }, expectedVersion: current.version });
    const asked = await env.cashier().payments.receipts.record(manual({ accountNumber: a.number, amount: 5_000n }) as never);
    expect(asked.status).toBe("pending_approval");
    await env.admin.config.set({ key, value: { levels: [{ label: "Accountant", permission: "payments:reverse", minAmount: "10000000" }], slaHours: 24 }, expectedVersion: current.version + 1 });
  });
});

describe("receipt cancellation (P-09)", () => {
  async function receipted(amount = 30_000n) {
    const a = await account();
    const done = await env.cashier().payments.receipts.record(manual({ accountNumber: a.number, amount }) as never);
    if (done.status !== "recorded") throw new Error("not recorded");
    return { a, eventId: done.eventId };
  }

  it("reverses the payment only after approval", async () => {
    const { a, eventId } = await receipted();
    const asked = await env.cashier().payments.receipts.requestCancellation({ paymentEventId: eventId, reasonCode: "WRONG_AMOUNT", note: "Keyed 300 not 30" });
    expect(asked.status).toBe("pending");
    await drain();
    expect(await states(eventId)).toEqual(["received", "matched", "allocated"]);
    expect(await balance(a.id)).toBe(-30_000n);
    await expectCode(env.cashier().approvals.approve({ id: asked.approvalId }), "FORBIDDEN");
    await env.accountant().approvals.approve({ id: asked.approvalId });
    await drain();
    expect(await states(eventId)).toEqual(["received", "matched", "allocated", "reversed"]);
    expect(await balance(a.id)).toBe(0n);
    const detail = await env.cashier().payments.get({ paymentEventId: eventId });
    expect(detail.receipt?.number).toBeTruthy();
    expect(detail.payment.state).toBe("reversed");
  });

  it("a rejected cancellation changes nothing; a cancelled or unposted payment cannot be asked again", async () => {
    const { a, eventId } = await receipted();
    const asked = await env.cashier().payments.receipts.requestCancellation({ paymentEventId: eventId, reasonCode: "OTHER", note: "x" });
    await env.accountant().approvals.reject({ id: asked.approvalId, note: "No" });
    await drain();
    expect(await balance(a.id)).toBe(-30_000n);
    const item = await unmatched();
    await expectCode(env.cashier().payments.receipts.requestCancellation({ paymentEventId: item.eventId, reasonCode: "OTHER", note: "x" }), "CONFLICT");
    await expectCode(env.cashier().payments.receipts.requestCancellation({ paymentEventId: eventId, reasonCode: "NOPE", note: "x" }), "BAD_REQUEST");
  });
});
