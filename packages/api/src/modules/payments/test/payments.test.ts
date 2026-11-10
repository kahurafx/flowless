import { withTenant } from "@flowless/db";
import { activationConfigSchema } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { systemEnv } from "../../../kernel/action-env";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { activationSetting, applicationSetting, recordApplicationInvoiced } from "../../accounts";
import { expectCode, setupBillingEnv, type BillingEnv } from "../../billing/test/test-support";
import { ingestPayment, type IngestInput, type IngestResult } from "..";

/*
 * P6-2: Payments core (P-02, P-03, P-05) on a private database. Org A has Accounts, Tariffs,
 * Billing and Payments; org B the same (the isolation canary covers the rest); org C has none of Payments.
 */

let env: BillingEnv;
let zone: string;
const MODULES = ["accounts", "tariffs", "billing", "payments"] as const;

beforeAll(async () => {
  env = await setupBillingEnv();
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

let n = 0;
const ref = () => `QX${(++n).toString().padStart(4, "0")}${randomUUID().slice(0, 4).toUpperCase()}`;

/** An active account with a name and optionally a phone. */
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

const ingest = (over: Partial<IngestInput> = {}): Promise<IngestResult> =>
  withTenant(env.t.app, env.orgA, (tx) =>
    ingestPayment(systemEnv(tx, env.orgA), { channel: "mpesa_c2b", providerReference: ref(), amount: 50_000n, currency: "KES", payload: { TransID: "raw" }, ...over }),
  );

const balance = async (accountId: string) => (await env.admin.billing.balance({ accountId })).balance;
const ledgerFor = (eventId: string) => env.rows(sql`select 1 from billing.ledger_transaction where source_ref = ${eventId} and entry_type = 'payment'`);
const states = async (eventId: string) =>
  (await env.rows<{ to_state: string }>(sql`select to_state from payments.payment_transition where payment_event_id = ${eventId} order by step`)).map((r) => r.to_state);

describe("matching on the account number (P-03) and posting (P-04)", () => {
  it("matches, posts through Billing and walks received, matched, allocated", async () => {
    const a = await account();
    const issued = await env.admin.billing.invoices.issueUsage(env.usage(a.id) as never);
    if (issued.outcome !== "issued") throw new Error("setup bill not issued");
    const total = issued.document.total;
    const result = await ingest({ amount: total + 10_000n, accountReference: a.number });
    expect(result).toMatchObject({ outcome: "recorded", state: "allocated", accountId: a.id });
    expect(result.posting).toMatchObject({ posted: true, replayed: false });
    expect(await states(result.eventId)).toEqual(["received", "matched", "allocated"]);
    expect(await balance(a.id)).toBe(-10_000n);
    const alloc = await env.rows<{ kind: string; amount: string }>(sql`select kind, amount::text from billing.payment_allocation where payment_event_id = ${result.eventId} order by kind`);
    expect(alloc).toEqual([{ kind: "credit", amount: "10000" }, { kind: "invoice", amount: total.toString() }]);
    const [last] = await env.rows<{ transaction_id: string; account_id: string; detail: { activation: unknown } }>(
      sql`select transaction_id, account_id, detail from payments.payment_transition where payment_event_id = ${result.eventId} order by step desc limit 1`,
    );
    expect(last!.account_id).toBe(a.id);
    expect(last!.transaction_id).toBeTruthy();
    expect(last!.detail.activation).toBeDefined();
  });

  it("matches the number ignoring case and surrounding spaces", async () => {
    const a = await account();
    const result = await ingest({ accountReference: `  ${a.number.toLowerCase()} ` });
    expect(result).toMatchObject({ state: "allocated", accountId: a.id });
  });

  it("goes unmatched for an unknown number or none, posts nothing and publishes the state", async () => {
    const unknown = await ingest({ accountReference: "NOSUCH999" });
    const none = await ingest({ accountReference: null });
    for (const r of [unknown, none]) {
      expect(r).toMatchObject({ outcome: "recorded", state: "unmatched", accountId: null, posting: null });
      expect(await states(r.eventId)).toEqual(["received", "unmatched"]);
      expect(await ledgerFor(r.eventId)).toHaveLength(0);
    }
    const events = await env.events(env.orgA, "payments.payment_state_changed");
    expect(events.filter((e) => e.paymentEventId === unknown.eventId).map((e) => e.toState).sort()).toEqual(["received", "unmatched"]);
    expect((await env.events(env.orgA, "payments.payment_recorded")).some((e) => e.paymentEventId === unknown.eventId)).toBe(true);
  });

  it("never applies a phone or name candidate, but shows them", async () => {
    const holder = await account({ name: "Wanjiru Kamau Njeri", phone: "0712345678" });
    const byPhone = await ingest({ accountReference: "WRONG-1", payerPhone: "+254712345678", payerName: "Someone Else" });
    expect(byPhone.state).toBe("unmatched");
    expect(byPhone.accountId).toBeNull();
    expect(byPhone.candidates).toEqual([expect.objectContaining({ accountId: holder.id, number: holder.number, basis: "phone" })]);
    const byName = await ingest({ accountReference: null, payerName: "wanjiru kamau" });
    expect(byName.state).toBe("unmatched");
    expect(byName.candidates).toEqual([expect.objectContaining({ accountId: holder.id, basis: "name" })]);
    for (const r of [byPhone, byName]) expect(await ledgerFor(r.eventId)).toHaveLength(0);
    expect(await balance(holder.id)).toBe(0n);
    // The detail read shows the same candidates to staff.
    const detail = await env.cashier().payments.get({ paymentEventId: byPhone.eventId });
    expect(detail.candidates.map((c) => c.accountId)).toEqual([holder.id]);
    expect(detail.payment.state).toBe("unmatched");
  });

  it("lets the account number win over a phone that belongs to another account", async () => {
    const phoneOwner = await account({ phone: "0722000111" });
    const target = await account();
    const result = await ingest({ accountReference: target.number, payerPhone: "0722000111" });
    expect(result).toMatchObject({ state: "allocated", accountId: target.id });
    expect(await balance(phoneOwner.id)).toBe(0n);
    expect(await balance(target.id)).toBe(-50_000n);
  });
});

describe("immutable events and de-duplication (P-02)", () => {
  it("records a repeat of a reference as a duplicate and never posts it twice", async () => {
    const a = await account();
    const providerReference = ref();
    const first = await ingest({ providerReference, accountReference: a.number });
    const again = await ingest({ providerReference, accountReference: a.number, payload: { TransID: "second callback" } });
    expect(again).toMatchObject({ outcome: "duplicate", state: "duplicate", duplicateOfEventId: first.eventId, posting: null });
    expect(again.eventId).not.toBe(first.eventId);
    expect(await states(again.eventId)).toEqual(["duplicate"]);
    expect(await states(first.eventId)).toEqual(["received", "matched", "allocated"]);
    expect(await balance(a.id)).toBe(-50_000n);
    expect(await ledgerFor(first.eventId)).toHaveLength(1);
    expect(await ledgerFor(again.eventId)).toHaveLength(0);
    // Both raw payloads are kept as received.
    const rows = await env.rows<{ payload: { TransID: string } }>(sql`select payload from payments.payment_event where organization_id = ${env.orgA} and provider_reference = ${providerReference} order by recorded_at, id`);
    expect(rows.map((r) => r.payload.TransID)).toEqual(["raw", "second callback"]);
  });

  it("flags a repeat with a different amount", async () => {
    const providerReference = ref();
    await ingest({ providerReference, accountReference: "NOSUCH" });
    const again = await ingest({ providerReference, accountReference: "NOSUCH", amount: 99_999n });
    expect(again.state).toBe("duplicate");
    const [row] = await env.rows<{ detail: { sameDetails: boolean }; reason: string }>(sql`select detail, reason from payments.payment_transition where payment_event_id = ${again.eventId}`);
    expect(row!.detail.sameDetails).toBe(false);
    expect(row!.reason).toMatch(/different amount/);
  });

  it("treats the same reference on another channel as another payment", async () => {
    const providerReference = ref();
    const a = await ingest({ providerReference, accountReference: "NOSUCH" });
    const b = await ingest({ providerReference, channel: "bank", accountReference: "NOSUCH" });
    expect(a.outcome).toBe("recorded");
    expect(b.outcome).toBe("recorded");
  });

  it("keeps exactly one original when the same callback arrives twice at once", async () => {
    const a = await account();
    const providerReference = ref();
    const results = await Promise.all([ingest({ providerReference, accountReference: a.number }), ingest({ providerReference, accountReference: a.number }), ingest({ providerReference, accountReference: a.number })]);
    expect(results.filter((r) => r.outcome === "recorded")).toHaveLength(1);
    expect(results.filter((r) => r.outcome === "duplicate")).toHaveLength(2);
    expect(await balance(a.id)).toBe(-50_000n);
  });

  it("refuses UPDATE and DELETE of events and transitions for the app role", async () => {
    const r = await ingest({ accountReference: "NOSUCH" });
    await expect(withTenant(env.t.app, env.orgA, (tx) => tx.execute(sql`update payments.payment_event set amount = 1 where id = ${r.eventId}`))).rejects.toThrow();
    await expect(withTenant(env.t.app, env.orgA, (tx) => tx.execute(sql`delete from payments.payment_transition where payment_event_id = ${r.eventId}`))).rejects.toThrow();
  });
});

describe("idempotent posting", () => {
  it("posting again is a replay: one ledger transaction, one set of allocations", async () => {
    const a = await account();
    const r = await ingest({ accountReference: a.number });
    const again = await env.cashier().payments.retryPosting({ paymentEventId: r.eventId });
    expect(again).toMatchObject({ posted: true, replayed: true });
    expect(await ledgerFor(r.eventId)).toHaveLength(1);
    expect(await states(r.eventId)).toEqual(["received", "matched", "allocated"]);
    expect(await balance(a.id)).toBe(-50_000n);
  });

  it("keeps a payment matched with a visible exception when posting fails, and recovers when Billing is licensed", async () => {
    const a = await account();
    // A currency the organization does not use: Billing refuses it, the payment stays matched.
    const bad = await ingest({ accountReference: a.number, currency: "USD" });
    expect(bad).toMatchObject({ state: "matched", posting: { posted: false } });
    const open = await env.rows<{ type: string; source: string; status: string }>(sql`select type, source, status from kernel.exception where subject_ref = ${(await env.rows<{ provider_reference: string }>(sql`select provider_reference from payments.payment_event where id = ${bad.eventId}`))[0]!.provider_reference} and status <> 'resolved'`);
    expect(open).toEqual([{ type: "JOB_FAILURE", source: "payments", status: "open" }]);

    // Without Billing the payment waits as matched; with it, a retry posts.
    await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "payments"]);
    const waiting = await ingest({ accountReference: a.number });
    expect(waiting).toMatchObject({ state: "matched", posting: { posted: false } });
    expect(await ledgerFor(waiting.eventId)).toHaveLength(0);
    await setEntitlements(env.t.app, env.orgA, [...MODULES]);
    expect(await env.cashier().payments.retryPosting({ paymentEventId: waiting.eventId })).toMatchObject({ posted: true });
    expect(await states(waiting.eventId)).toEqual(["received", "matched", "allocated"]);
    expect(await balance(a.id)).toBe(-50_000n);
  });

  it("marks an application paid when the event names one", async () => {
    const current = (await env.admin.config.list()).find((s) => s.key === applicationSetting.key)!;
    await env.admin.config.set({ key: applicationSetting.key, value: { survey: { required: false }, invoice: { required: true }, installation: { required: false } }, expectedVersion: current.version });
    const customer = await env.admin.accounts.customers.create({ type: "person", name: "Applicant" });
    const app = await env.admin.accounts.applications.create({ customerId: customer.id, address: "Plot 9" });
    await env.admin.accounts.applications.submitApplication({ applicationId: app.application.id });
    await withTenant(env.t.app, env.orgA, (tx) => recordApplicationInvoiced(systemEnv(tx, env.orgA), { applicationId: app.application.id, invoiceRef: "INV-APP-1" }));
    const payer = await account();
    const providerReference = ref();
    const r = await ingest({ providerReference, accountReference: payer.number, applicationId: app.application.id });
    expect(r.state).toBe("allocated");
    const got = await env.admin.accounts.applications.get({ id: app.application.id });
    expect(got).toMatchObject({ stage: "payment", paymentRef: providerReference });
    // An application at the wrong stage does not undo the posting; it is an exception.
    const other = await env.admin.accounts.applications.create({ customerId: customer.id, address: "Plot 10" });
    const bad = await ingest({ accountReference: payer.number, applicationId: other.application.id });
    expect(bad.state).toBe("allocated");
    const [detail] = await env.rows<{ detail: { applicationPaid: { ok: boolean } } }>(sql`select detail from payments.payment_transition where payment_event_id = ${bad.eventId} and to_state = 'allocated'`);
    expect(detail!.detail.applicationPaid.ok).toBe(false);
  });
});

describe("pushes and reversal (P-05)", () => {
  it("moves a pending push to received on its callback instead of calling it a duplicate", async () => {
    const a = await account();
    const providerReference = ref();
    const push = await ingest({ providerReference, channel: "mpesa_stk", state: "pending", accountReference: a.number });
    expect(push).toMatchObject({ outcome: "recorded", state: "pending" });
    const callback = await ingest({ providerReference, channel: "mpesa_stk", accountReference: a.number, payload: { ResultCode: 0 } });
    expect(callback).toMatchObject({ outcome: "advanced", state: "allocated", eventId: push.eventId });
    expect(await states(push.eventId)).toEqual(["pending", "received", "matched", "allocated"]);
    const repeat = await ingest({ providerReference, channel: "mpesa_stk", accountReference: a.number });
    expect(repeat.outcome).toBe("duplicate");
    expect(await balance(a.id)).toBe(-50_000n);
  });

  it("reverses a posted payment by mirror, once, and refuses an impossible move", async () => {
    const a = await account();
    const r = await ingest({ accountReference: a.number });
    const unmatched = await ingest({ accountReference: "NOSUCH" });
    await expectCode(env.cashier().payments.reverse({ paymentEventId: r.eventId, reason: "Bounced" }), "FORBIDDEN");
    const done = await env.accountant().payments.reverse({ paymentEventId: r.eventId, reason: "Bounced" });
    expect(done).toMatchObject({ state: "reversed", replayed: false });
    expect(await balance(a.id)).toBe(0n);
    expect(await states(r.eventId)).toEqual(["received", "matched", "allocated", "reversed"]);
    expect(await env.accountant().payments.reverse({ paymentEventId: r.eventId, reason: "Bounced" })).toMatchObject({ replayed: true });
    expect(await env.rows(sql`select 1 from billing.ledger_transaction where source_ref = ${r.eventId} and entry_type = 'reversal'`)).toHaveLength(1);
    // Reversing an unmatched payment writes no ledger entry.
    expect(await env.accountant().payments.reverse({ paymentEventId: unmatched.eventId, reason: "Returned to payer" })).toMatchObject({ state: "reversed", transactionId: null });
    // A reversed payment cannot be posted.
    await expectCode(env.cashier().payments.retryPosting({ paymentEventId: r.eventId }), "CONFLICT");
  });
});

describe("the queue (P-05)", () => {
  it("lists every state in one queue with filters, a cursor and counts", async () => {
    const a = await account();
    const providerReference = `QUEUE${randomUUID().slice(0, 6).toUpperCase()}`;
    const posted = await ingest({ providerReference: `${providerReference}A`, accountReference: a.number, payerName: "Queue Payer" });
    const lost = await ingest({ providerReference: `${providerReference}B`, accountReference: "NOSUCH", channel: "bank" });
    const dup = await ingest({ providerReference: `${providerReference}A`, accountReference: a.number });
    const cashier = env.cashier();

    const all = await cashier.payments.queue({ search: providerReference });
    expect(all.items.map((i) => [i.id, i.state])).toEqual(expect.arrayContaining([[posted.eventId, "allocated"], [lost.eventId, "unmatched"], [dup.eventId, "duplicate"]]));
    expect(all.items).toHaveLength(3);
    expect(all.items.find((i) => i.id === posted.eventId)).toMatchObject({ accountNumber: a.number, amount: 50_000n, currency: "KES", channel: "mpesa_c2b" });

    expect((await cashier.payments.queue({ search: providerReference, states: ["unmatched", "duplicate"] })).items.map((i) => i.state).sort()).toEqual(["duplicate", "unmatched"]);
    expect((await cashier.payments.queue({ search: providerReference, channels: ["bank"] })).items.map((i) => i.id)).toEqual([lost.eventId]);
    expect((await cashier.payments.queue({ accountId: a.id })).items.every((i) => i.accountId === a.id)).toBe(true);

    const first = await cashier.payments.queue({ search: providerReference, limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    const second = await cashier.payments.queue({ search: providerReference, limit: 2, cursor: first.nextCursor! });
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map((i) => i.id)).size).toBe(3);

    const counts = await cashier.payments.counts();
    expect(counts.allocated).toBeGreaterThan(0);
    expect(counts.unmatched).toBeGreaterThan(0);
    expect(counts.duplicate).toBeGreaterThan(0);
    expect(Object.keys(counts).sort()).toEqual(["allocated", "duplicate", "failed", "initiated", "matched", "pending", "received", "reconciled", "reversed", "unmatched"]);

    const detail = await cashier.payments.get({ paymentEventId: posted.eventId });
    expect(detail.history.map((h) => h.toState)).toEqual(["received", "matched", "allocated"]);
    expect(detail.payload).toEqual({ TransID: "raw" });
  });

  it("is invisible to another organization and to an unlicensed one", async () => {
    const r = await ingest({ accountReference: "NOSUCH" });
    await expectCode(env.outsider().payments.get({ paymentEventId: r.eventId }), "NOT_FOUND");
    expect((await env.outsider().payments.queue({ search: "QX" })).items).toEqual([]);
    await expectCode(env.bare().payments.queue({}), "NOT_FOUND");
    await expectCode(env.admin.payments.get({ paymentEventId: randomUUID() }), "NOT_FOUND");
  });
});
