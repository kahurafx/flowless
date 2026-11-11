import { enqueueEvent, withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

process.env.COMMUNICATIONS_CREDENTIALS_KEY = randomBytes(32).toString("base64");

import { setEntitlements } from "../../../kernel/entitlement-store";
import { drainOutbox } from "../../../kernel/events";
import { runJobs } from "../../../kernel/jobs";
import { addMember, callerFor, type Member } from "../../../test-support";
import { consumers, jobs } from "../../../wiring";
import { receiveCallback } from "../callbacks";
import { fakeSms } from "../providers";

let t: TestDatabase;
let owner: Member;
let clerk: Member;
let token: string;
const A = tenants.a.id;
const B = tenants.b.id;

beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, A, "owner");
  clerk = await addMember(t, A, "clerk");
  await addMember(t, B, "owner");
  await setEntitlements(t.app, A, ["communications", "accounts"]);
  await setEntitlements(t.app, B, []);
  const caller = callerFor(t, owner);
  token = (await caller.communications.providers.set({ provider: "fake", credentials: { unitCost: 80, currency: "KES" }, expectedVersion: 0, reason: "test" })).callbackToken!;
  await caller.communications.templates.seedDefaults();
});
afterAll(() => t?.stop());
beforeEach(async () => {
  fakeSms.reset();
  await setSetting("communications.wallet", { lowBalanceThreshold: 0, currency: "KES", varianceTolerance: 0 });
  await setSetting("communications.reminderFee", { enabled: false, amount: 0, currency: "KES", mode: "confirmed_delivery" });
  await setBalance(10_000n);
});

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const rows = (query: ReturnType<typeof sql>) => t.admin.execute<Row>(query);
const balance = async (currency = "KES") => BigInt((await rows(sql`select coalesce(sum(amount),0)::text as b from communications.wallet_ledger where organization_id = ${A} and currency = ${currency}`))[0]!.b);
let n = 0;
/** Moves the KES balance to `target` with an adjustment (the ledger stays append-only). */
async function setBalance(target: bigint) {
  const delta = target - (await balance());
  if (delta !== 0n) await t.admin.execute(sql`insert into communications.wallet_ledger (organization_id, kind, amount, currency, note) values (${A}, 'adjustment', ${delta}, 'KES', ${`test ${++n}`})`);
}
async function setSetting(key: string, value: unknown) {
  const caller = callerFor(t, owner);
  const history = await caller.config.history({ key });
  await caller.config.set({ key, value, expectedVersion: history.length });
}
const run = async () => {
  await drainOutbox(t.app, consumers);
  await runJobs(t.app, jobs, { batch: 50 });
  await drainOutbox(t.app, consumers);
  return runJobs(t.app, jobs, { batch: 50 });
};

/** A reading reminder to a new account: the message Metering's prompt asks for, purpose reading_request. */
async function reminder(): Promise<{ accountId: string; ref: string }> {
  const caller = callerFor(t, owner);
  const c = await caller.accounts.customers.create({ type: "person", name: "Wanjiru Kamau", contacts: [{ channel: "phone", value: `07${String(10_000_000 + Math.floor(Math.random() * 89_999_999))}`, isPrimary: true }] });
  const account = await caller.accounts.create({ customerId: c.id });
  const servicePointId = randomUUID();
  await withTenant(t.app, A, (tx) => enqueueEvent(tx, { organizationId: A, type: "metering.self_read_prompt_due", version: 1, payload: { servicePointId, accountId: account.id, consecutiveMisses: 2, cycleDate: "2026-11-30" } }));
  return { accountId: account.id, ref: `${servicePointId}:2026-11-30` };
}
const deliver = async (ref: string, status: "delivered" | "failed" = "delivered") => {
  const [m] = await rows(sql`select provider_reference from communications.message where organization_id = ${A} and subject_ref = ${ref}`);
  await receiveCallback(t.app, { provider: "fake", token, kind: "delivery", rawBody: JSON.stringify({ id: m!.provider_reference, status }), headers: {} });
  await run();
};
const fees = (ref: string) => rows(sql`select f.* from communications.reminder_fee f join communications.message m on m.id = f.message_id where f.organization_id = ${A} and m.subject_ref = ${ref}`);
const feeEvents = async (ref: string) => (await rows(sql`select payload from kernel.outbox_event o where o.organization_id = ${A} and o.type = 'communications.reminder_fee_due' and o.payload->>'subjectRef' = ${ref}`));

describe("wallet top-ups (N-05)", () => {
  it("adds money once per reference, audited, per currency, for staff who configure", async () => {
    const caller = callerFor(t, owner);
    const first = await caller.communications.wallet.topUp({ amount: 5_000n, currency: "KES", reference: "MPESA-1", note: "Top-up" });
    expect(first).toMatchObject({ replayed: false, balance: 15_000n });
    const again = await caller.communications.wallet.topUp({ amount: 5_000n, currency: "KES", reference: "MPESA-1" });
    expect(again).toMatchObject({ id: first.id, replayed: true, balance: 15_000n });
    await expect(caller.communications.wallet.topUp({ amount: 6_000n, currency: "KES", reference: "MPESA-1" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await balance()).toBe(15_000n);
    await caller.communications.wallet.topUp({ amount: 7n, currency: "USD", reference: "WIRE-1" });
    expect(await caller.communications.wallet.balance()).toEqual([
      { currency: "KES", balance: 15_000n },
      { currency: "USD", balance: 7n },
    ]);
    const ledger = await caller.communications.wallet.ledger({ currency: "KES", limit: 5 });
    expect(ledger[0]).toMatchObject({ kind: "top_up", amount: 5_000n, reference: "MPESA-1", actorUserId: owner.userId });
    const audited = await rows(sql`select count(*)::int as n from kernel.audit_log where organization_id = ${A} and action = 'communications.wallet_top_up'`);
    expect(audited[0]!.n).toBe(2);
    await expect(callerFor(t, clerk).communications.wallet.topUp({ amount: 1n, currency: "KES", reference: "X" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // The ledger is append-only.
    await expect(t.app.execute(sql`update communications.wallet_ledger set amount = amount + 1`)).rejects.toThrow();
    // Unlicensed: the module does not answer.
    const other = callerFor(t, await addMember(t, B, "admin"));
    await expect(other.communications.wallet.topUp({ amount: 1n, currency: "KES", reference: "X" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("low balance alert (N-05)", () => {
  it("fires once per crossing: exception and in-app notice to those who configure, cleared by a top-up", async () => {
    await setSetting("communications.wallet", { lowBalanceThreshold: 900, currency: "KES", varianceTolerance: 0 });
    await setBalance(1_000n);
    const notices = async () => (await rows(sql`select recipient_user_id from kernel.notification where organization_id = ${A} and topic = 'communications.wallet_low'`)).map((r) => r.recipient_user_id);
    const open = () => rows(sql`select id, occurrences from kernel.exception where organization_id = ${A} and type = 'WALLET_LOW_BALANCE' and status <> 'resolved'`);

    await reminder();
    await run();
    expect(await balance()).toBe(920n); // still over the threshold
    expect(await open()).toHaveLength(0);

    await reminder();
    await run();
    expect(await balance()).toBe(840n);
    expect(await open()).toHaveLength(1);
    expect(await notices()).toEqual([owner.userId]); // the clerk does not hold communications:configure

    await reminder();
    await run();
    expect(await balance()).toBe(760n);
    expect(await notices()).toHaveLength(1); // still the same crossing
    expect(await open()).toHaveLength(1);

    await callerFor(t, owner).communications.wallet.topUp({ amount: 5_000n, currency: "KES", reference: "MPESA-LOW-1" });
    expect(await open()).toHaveLength(0);

    await setBalance(950n);
    await reminder();
    await run();
    expect(await balance()).toBe(870n);
    expect(await open()).toHaveLength(1);
    expect(await notices()).toHaveLength(2); // a new crossing alerts again
  });
});

describe("reconciliation to the provider (N-05)", () => {
  it("agrees when ledger and cost agree, and records a visible variance exception when they do not", async () => {
    const caller = callerFor(t, owner);
    const variance = () => rows(sql`select status, detail from kernel.exception where organization_id = ${A} and type = 'WALLET_VARIANCE' order by raised_at desc`);
    await reminder();
    await run();
    const [ok] = await caller.communications.wallet.reconcile();
    expect(ok).toMatchObject({ currency: "KES", ok: true, variance: 0n });
    expect(ok!.providerCost).toBeGreaterThanOrEqual(80n);
    expect(ok!.ledgerCharged).toBe(ok!.providerCost);
    const base = ok!.providerCost;
    expect((await variance()).filter((e) => e.status !== "resolved")).toHaveLength(0);

    // A message the provider says cost 70 with no charge in the ledger.
    const orphan = randomUUID();
    await t.admin.execute(sql`insert into communications.message (id, organization_id, channel, purpose, subject_type, subject_ref, recipient, template_key, language, body, status, provider, provider_reference, cost, currency, submitted_at)
      values (${orphan}, ${A}, 'sms', 'reminder', 'test', ${orphan}, '254700000009', 'x', 'en', 'x', 'submitted', 'fake', ${`fake-${orphan}`}, 70, 'KES', now())`);
    const [bad] = await caller.communications.wallet.reconcile();
    expect(bad).toMatchObject({ ok: false, providerCost: base + 70n, ledgerCharged: base, variance: -70n });
    expect(bad!.mismatches).toEqual([{ messageId: orphan, cost: 70n, charged: 0n }]);
    const open = (await variance()).filter((e) => e.status !== "resolved");
    expect(open).toHaveLength(1);
    expect(open[0]!.detail).toContain("difference -70");
    // Running it again keeps one exception.
    await caller.communications.wallet.reconcile();
    expect((await variance()).filter((e) => e.status !== "resolved")).toHaveLength(1);

    // The missing charge is entered (an append), and the exception clears.
    await t.admin.execute(sql`insert into communications.wallet_ledger (organization_id, kind, amount, currency, message_id) values (${A}, 'charge', -70, 'KES', ${orphan})`);
    expect((await caller.communications.wallet.reconcile())[0]).toMatchObject({ ok: true, variance: 0n });
    expect((await variance()).filter((e) => e.status !== "resolved")).toHaveLength(0);

    // The provider's own balance, where it can be asked.
    const ledgerBalance = await balance();
    fakeSms.providerBalance = { amount: ledgerBalance - 500n, currency: "KES" };
    const [off] = await caller.communications.wallet.reconcile();
    expect(off!.providerBalance).toEqual({ amount: ledgerBalance - 500n, ledgerBalance, variance: 500n });
    expect(off!.ok).toBe(false);
    fakeSms.providerBalance = { amount: ledgerBalance, currency: "KES" };
    expect((await caller.communications.wallet.reconcile())[0]!.ok).toBe(true);
    expect((await variance()).filter((e) => e.status !== "resolved")).toHaveLength(0);
  });

  it("runs as a job too", async () => {
    await withTenant(t.app, A, async (tx) => {
      const { enqueueJob } = await import("../../../kernel/jobs");
      const { reconcileWalletJob } = await import("../wallet");
      await enqueueJob(tx, A, reconcileWalletJob, {}, { idempotencyKey: `test-${randomUUID()}` });
    });
    await runJobs(t.app, jobs, { batch: 10 });
    const done = await rows(sql`select status, last_error from kernel.job where organization_id = ${A} and type = 'communications.reconcile_wallet' order by created_at desc limit 1`);
    expect(done[0]).toMatchObject({ status: "done", last_error: null });
  });
});

describe("reading-reminder fee (N-06)", () => {
  it("is off by default: delivery charges nobody", async () => {
    const { ref } = await reminder();
    await run();
    await deliver(ref);
    expect(await fees(ref)).toHaveLength(0);
    expect(await feeEvents(ref)).toHaveLength(0);
  });

  it("on confirmed delivery: due only when delivered, once per message", async () => {
    await setSetting("communications.reminderFee", { enabled: true, amount: 50, currency: "KES", mode: "confirmed_delivery" });
    const { ref, accountId } = await reminder();
    await run();
    expect((await rows(sql`select status from communications.message where subject_ref = ${ref}`))[0]!.status).toBe("submitted");
    expect(await fees(ref)).toHaveLength(0); // submitted is not enough
    await deliver(ref);
    const due = await fees(ref);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ account_id: accountId, amount: "50", currency: "KES", mode: "confirmed_delivery" });
    expect(await feeEvents(ref)).toEqual([{ payload: expect.objectContaining({ accountId, amount: "50", currency: "KES", mode: "confirmed_delivery" }) }]);
    // The same report again, and a sweep, due nothing more.
    await deliver(ref);
    expect(await fees(ref)).toHaveLength(1);
    expect(await feeEvents(ref)).toHaveLength(1);
    // A failed message is never charged.
    const failed = await reminder();
    await run();
    await deliver(failed.ref, "failed");
    expect(await fees(failed.ref)).toHaveLength(0);
  });

  it("on submit: due at acceptance, once", async () => {
    await setSetting("communications.reminderFee", { enabled: true, amount: 50, currency: "KES", mode: "on_submit" });
    const { ref } = await reminder();
    await run();
    expect(await fees(ref)).toHaveLength(1);
    await deliver(ref);
    expect(await fees(ref)).toHaveLength(1);
    expect(await feeEvents(ref)).toHaveLength(1);
  });

  it("applies to reading reminders only, and refuses an enabled fee without an amount", async () => {
    await setSetting("communications.reminderFee", { enabled: true, amount: 50, currency: "KES", mode: "on_submit" });
    const caller = callerFor(t, owner);
    const c = await caller.accounts.customers.create({ type: "person", name: "Bill Payer", contacts: [{ channel: "phone", value: "0712000111", isPrimary: true }] });
    const account = await caller.accounts.create({ customerId: c.id });
    const documentId = randomUUID();
    await withTenant(t.app, A, (tx) =>
      enqueueEvent(tx, { organizationId: A, type: "billing.document_issued", version: 1, payload: { documentId, number: "INV-1", accountId: account.id, invoiceTypeId: randomUUID(), currency: "KES", total: "1000", issuedOn: "2026-11-01", dueOn: null, periodFrom: null, periodTo: null, issuedByUserId: null, kind: "invoice", relatedDocumentId: null, replacesDocumentId: null } }),
    );
    await run();
    expect((await rows(sql`select status from communications.message where subject_ref = ${documentId}`))[0]!.status).toBe("submitted");
    expect(await fees(documentId)).toHaveLength(0);
    const history = await caller.config.history({ key: "communications.reminderFee" });
    await expect(caller.config.set({ key: "communications.reminderFee", value: { enabled: true, amount: 0, currency: "KES", mode: "on_submit" }, expectedVersion: history.length })).rejects.toBeTruthy();
  });
});
