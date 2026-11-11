import { withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

process.env.COMMUNICATIONS_CREDENTIALS_KEY = randomBytes(32).toString("base64");

import { setEntitlements } from "../../../kernel/entitlement-store";
import { drainOutbox, replayEvents } from "../../../kernel/events";
import { notify } from "../../../kernel/notification-store";
import { runJobs } from "../../../kernel/jobs";
import { consumers, jobs } from "../../../wiring";
import { addMember, callerFor, type Member } from "../../../test-support";
import { notificationRequestedConsumer } from "../consume";
import { receiveCallback } from "../callbacks";
import { deliverOne } from "../deliver";
import { deliverySettingSchema } from "../settings";
import { fakeSms } from "../providers";
import { sweepMessageDelivery } from "../jobs";

let t: TestDatabase;
let owner: Member;
let token: string;
const A = tenants.a.id;
const B = tenants.b.id;
const setting = deliverySettingSchema.parse({});
const PHONE = "0712345678";
const MSISDN = "254712345678";

beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, A, "owner");
  await setEntitlements(t.app, A, ["communications"]);
  await setEntitlements(t.app, B, []);
  await t.admin.execute(sql`insert into communications.template (organization_id, key, language, channel, purpose, body) values (${A}, 'billing.invoice_issued', 'en', 'sms', 'invoice', 'Hello {{name}}, your bill is {{amount}}.')`);
  const set = await callerFor(t, owner).communications.providers.set({ provider: "fake", credentials: { unitCost: 80, currency: "KES" }, expectedVersion: 0, reason: "test" });
  token = set.callbackToken!;
});
afterAll(() => t?.stop());
beforeEach(async () => {
  fakeSms.reset();
  await topUp(10_000n);
});
afterEach(async () => {
  await t.admin.execute(sql`delete from kernel.job where organization_id = ${A}`);
});

let n = 0;
const topUp = (amount: bigint) =>
  t.admin.execute(sql`insert into communications.wallet_ledger (organization_id, kind, amount, currency, reference) values (${A}, 'top_up', ${amount}, 'KES', ${`top-${++n}`})`);

async function ask(input: { phone?: string; userId?: string; key?: string; data?: Record<string, unknown>; template?: string }) {
  const key = input.key ?? `inv-${++n}`;
  const result = await withTenant(t.app, A, (tx) =>
    notify(tx, A, {
      to: { phone: input.phone, userId: input.userId },
      channels: ["sms"],
      topic: "billing.invoice_issued",
      title: "Invoice",
      template: input.template,
      data: input.data ?? { name: "Wanjiru", amount: "KES 100" },
      dedupeKey: key,
    }),
  );
  return { key, result };
}

const run = async () => {
  await drainOutbox(t.app, consumers);
  return runJobs(t.app, jobs, { batch: 50 });
};
const messages = (key?: string) => t.admin.execute<Record<string, any>>(sql`select * from communications.message where organization_id = ${A} ${key ? sql`and subject_ref = ${key}` : sql``}`); // eslint-disable-line @typescript-eslint/no-explicit-any
const fallbacks = (key: string) => t.admin.execute<Record<string, any>>(sql`select * from communications.fallback_queue where organization_id = ${A} and subject_ref = ${key}`); // eslint-disable-line @typescript-eslint/no-explicit-any
const exceptions = (dedupe: string) => t.admin.execute<Record<string, any>>(sql`select * from kernel.exception where organization_id = ${A} and dedupe_key like ${dedupe}`); // eslint-disable-line @typescript-eslint/no-explicit-any
const balance = async () => BigInt((await t.admin.execute<{ b: string }>(sql`select coalesce(sum(amount),0)::text as b from communications.wallet_ledger where organization_id = ${A}`))[0]!.b);
const report = (body: unknown, tok = token, provider = "fake") => receiveCallback(t.app, { provider, token: tok, kind: "delivery", rawBody: JSON.stringify(body), headers: {} });

describe("delivery pipeline (N-01 to N-05)", () => {
  it("renders, sends, charges the wallet once, and a delivery report completes it", async () => {
    const before = await balance();
    const { key } = await ask({ phone: PHONE });
    await run();
    const [msg] = await messages(key);
    expect(msg).toMatchObject({ status: "submitted", recipient: MSISDN, body: "Hello Wanjiru, your bill is KES 100.", purpose: "invoice", attempts: 1 });
    expect(fakeSms.sent).toHaveLength(1);
    expect(await balance()).toBe(before - 80n);

    const ref = msg!.provider_reference as string;
    expect((await report({ id: ref, status: "delivered" })).status).toBe(200);
    expect((await report({ id: ref, status: "delivered" })).status).toBe(200); // a provider retry
    await run();
    expect((await messages(key))[0]).toMatchObject({ status: "delivered" });
    const receipts = await t.admin.execute<{ outcome: string }>(sql`select outcome from communications.provider_receipt where message_id = ${msg!.id} order by received_at`);
    expect(receipts.map((r) => r.outcome)).toEqual(["accepted", "delivered"]);
    expect(await balance()).toBe(before - 80n);
    const events = await t.admin.execute<{ n: number }>(sql`select count(*)::int as n from kernel.outbox_event where organization_id = ${A} and type = 'communications.message_state_changed' and payload->>'messageId' = ${msg!.id}`);
    expect(events[0]!.n).toBe(3); // queued, submitted, delivered
  });

  it("is idempotent: the same dedupe key, a repeated event and a replay never duplicate a message", async () => {
    const { key } = await ask({ phone: PHONE, key: "dup-1" });
    await ask({ phone: PHONE, key: "dup-1" });
    await run();
    expect(await messages(key)).toHaveLength(1);
    expect(fakeSms.sent).toHaveLength(1);
    expect(await replayEvents(t.app, notificationRequestedConsumer as never, { organizationId: A })).toBeGreaterThan(0);
    await run();
    expect(await messages(key)).toHaveLength(1);
    expect(fakeSms.sent).toHaveLength(1);
  });

  it("never submits a placeholder or missing number: it goes to the fallback queue with a reason (N-04)", async () => {
    const a = await ask({ phone: "0777777777", key: "ph-1" });
    const b = await ask({ phone: "254000000000", key: "ph-2" });
    const c = await ask({ userId: "11111111-1111-4111-8111-111111111111", key: "ph-3" });
    const d = await ask({ phone: "12", key: "ph-4" });
    await run();
    expect(fakeSms.sent).toHaveLength(0);
    expect(await messages("ph-1")).toHaveLength(0);
    expect((await fallbacks(a.key))[0]).toMatchObject({ reason: "placeholder_phone", route: "print" });
    expect((await fallbacks(b.key))[0]).toMatchObject({ reason: "placeholder_phone" });
    expect((await fallbacks(c.key))[0]).toMatchObject({ reason: "no_phone" });
    expect((await fallbacks(d.key))[0]).toMatchObject({ reason: "no_phone" });
    const published = await t.admin.execute<{ n: number }>(sql`select count(*)::int as n from kernel.outbox_event where organization_id = ${A} and type = 'communications.message_fallback_queued' and payload->>'subjectRef' = 'ph-1'`);
    expect(published[0]!.n).toBe(1);
    // A repeat does not list it twice.
    await ask({ phone: "0777777777", key: "ph-1" });
    await run();
    expect(await fallbacks("ph-1")).toHaveLength(1);
  });

  it("does not message an opted-out number, and lists why", async () => {
    await t.admin.execute(sql`insert into communications.opt_out (organization_id, channel, address) values (${A}, 'sms', '254722000111')`);
    const { key } = await ask({ phone: "0722 000 111", key: "oo-1" });
    await run();
    expect(fakeSms.sent).toHaveLength(0);
    expect((await fallbacks(key))[0]).toMatchObject({ reason: "opted_out" });
    // Opting out after queueing also stops the send.
    await t.admin.execute(sql`insert into communications.message (organization_id, channel, purpose, subject_type, subject_ref, recipient, template_key, language, body) values (${A}, 'sms', 'other', 'x', 'oo-2', '254722000111', 'k', 'en', 'hi')`);
    const [row] = await messages("oo-2");
    await withTenant(t.app, A, (tx) => deliverOne(tx, A, row!.id, setting, new Date()));
    expect((await messages("oo-2"))[0]).toMatchObject({ status: "failed" });
    expect(fakeSms.sent).toHaveLength(0);
  });

  it("lists a missing template instead of dropping the notice", async () => {
    const { key } = await ask({ phone: PHONE, key: "nt-1", template: "no.such" });
    const missing = await ask({ phone: PHONE, key: "nt-2", data: {} });
    await run();
    expect((await fallbacks(key))[0]).toMatchObject({ reason: "no_template" });
    expect((await fallbacks(missing.key))[0]).toMatchObject({ reason: "no_template" });
    expect(fakeSms.sent).toHaveLength(0);
  });

  it("retries a failing send with backoff, caps the attempts, then fails visibly with an exception and a fallback entry (N-03, NF-24)", async () => {
    fakeSms.behavior = () => "throw";
    const walletBefore = await balance();
    const { key } = await ask({ phone: PHONE, key: "rt-1" });
    await run();
    let [msg] = await messages(key);
    expect(msg).toMatchObject({ status: "queued", attempts: 1 });
    expect(new Date(msg!.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
    // Not due yet: nothing happens.
    expect(await withTenant(t.app, A, (tx) => deliverOne(tx, A, msg!.id, setting, new Date()))).toBe("skipped");
    let now = Date.now();
    for (let i = 2; i <= 5; i += 1) {
      now += 61 * 60_000;
      await withTenant(t.app, A, (tx) => deliverOne(tx, A, msg!.id, setting, new Date(now)));
    }
    [msg] = await messages(key);
    expect(msg).toMatchObject({ status: "failed", attempts: 5 });
    expect(msg!.last_error).toMatch(/network down/);
    // Further runs do nothing (the cap holds).
    expect(await withTenant(t.app, A, (tx) => deliverOne(tx, A, msg!.id, setting, new Date(now + 3_600_000)))).toBe("skipped");
    expect((await fallbacks(key))[0]).toMatchObject({ reason: "delivery_failed" });
    expect((await exceptions(`communications.failed:${msg!.id}`))[0]).toMatchObject({ type: "UNDELIVERED_MESSAGE", status: "open", subject_ref: msg!.id });
    expect(await balance()).toBe(walletBefore); // nothing charged for failed sends
    expect(fakeSms.sent).toHaveLength(0);
  });

  it("fails a permanent refusal at once", async () => {
    fakeSms.behavior = () => "reject_permanent";
    const { key } = await ask({ phone: PHONE, key: "rp-1" });
    await run();
    expect((await messages(key))[0]).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("holds messages when the wallet cannot cover them, visibly, and sends them once it can (N-05)", async () => {
    // The ledger is append-only: spend the balance with an adjustment.
    const have = await balance();
    await t.admin.execute(sql`insert into communications.wallet_ledger (organization_id, kind, amount, currency, note) values (${A}, 'adjustment', ${-have}, 'KES', 'drain')`);
    const { key } = await ask({ phone: PHONE, key: "wl-1" });
    await run();
    const [held] = await messages(key);
    expect(held).toMatchObject({ status: "queued" });
    expect(held!.last_error).toMatch(/wallet/i);
    expect(fakeSms.sent).toHaveLength(0);
    expect((await exceptions("communications.hold:wallet"))[0]).toMatchObject({ type: "UNDELIVERED_MESSAGE", status: "open" });

    await topUp(1_000n);
    await withTenant(t.app, A, (tx) => deliverOne(tx, A, held!.id, setting, new Date(Date.now() + 16 * 60_000)));
    expect((await messages(key))[0]).toMatchObject({ status: "submitted" });
    expect((await exceptions("communications.hold:wallet"))[0]).toMatchObject({ status: "resolved" });
  });

  it("holds when no provider is enabled", async () => {
    await callerFor(t, owner).communications.providers.setEnabled({ provider: "fake", enabled: false, reason: "off" });
    try {
      const { key } = await ask({ phone: PHONE, key: "np-1" });
      await run();
      expect((await messages(key))[0]).toMatchObject({ status: "queued" });
      expect((await exceptions("communications.hold:provider"))[0]).toMatchObject({ status: "open" });
      expect(fakeSms.sent).toHaveLength(0);
    } finally {
      await callerFor(t, owner).communications.providers.setEnabled({ provider: "fake", enabled: true, reason: "on" });
    }
  });

  it("a failed delivery report fails the message with an exception; a late 'delivered' does not undo it", async () => {
    const { key } = await ask({ phone: PHONE, key: "df-1" });
    await run();
    const [msg] = await messages(key);
    const ref = msg!.provider_reference as string;
    await report({ id: ref, status: "failed", reason: "Absent subscriber" });
    await run();
    expect((await messages(key))[0]).toMatchObject({ status: "failed", last_error: "Absent subscriber" });
    expect((await exceptions(`communications.failed:${msg!.id}`))).toHaveLength(1);
    await report({ id: ref, status: "delivered" });
    await run();
    expect((await messages(key))[0]).toMatchObject({ status: "failed" });
  });

  it("the sweep asks the provider about a message with no report and fails one that never reports", async () => {
    const { key } = await ask({ phone: PHONE, key: "pl-1" });
    const second = await ask({ phone: PHONE, key: "pl-2" });
    await run();
    const [m1] = await messages(key);
    const [m2] = await messages(second.key);
    fakeSms.statuses.set(m1!.provider_reference, { state: "delivered", reason: "polled" });
    await t.admin.execute(sql`update communications.message set submitted_at = now() - interval '2 hours' where id = ${m1!.id}`);
    await t.admin.execute(sql`update communications.message set submitted_at = now() - interval '80 hours' where id = ${m2!.id}`);
    expect(await sweepMessageDelivery(t.app, { now: new Date() })).toBeGreaterThanOrEqual(1);
    await runJobs(t.app, jobs, { batch: 50 });
    expect((await messages(key))[0]).toMatchObject({ status: "delivered" });
    expect((await messages(second.key))[0]).toMatchObject({ status: "failed" });
    expect((await messages(second.key))[0]!.last_error).toMatch(/No delivery report/);
  });
});

describe("delivery-report callback authentication (N-02, NF-20)", () => {
  const body = { id: "fake-x", status: "delivered" };
  const inbox = async () => (await t.admin.execute<{ n: number }>(sql`select count(*)::int as n from communications.callback_inbox where organization_id = ${A}`))[0]!.n;

  it("rejects a wrong secret, a malformed token, an unlicensed organization and an unknown provider, storing nothing", async () => {
    const before = await inbox();
    expect((await report(body, `${A}.wrong-secret`)).status).toBe(401);
    expect((await report(body, "not-a-token")).status).toBe(401);
    expect((await report(body, `${B}.${token.split(".")[1]}`)).status).toBe(401);
    expect((await report(body, token, "nope")).status).toBe(404);
    expect((await receiveCallback(t.app, { provider: "fake", token, kind: "other", rawBody: "{}", headers: {} })).status).toBe(404);
    expect(await inbox()).toBe(before);
  });

  it("rejects a callback while the provider is disabled or the secret was rotated", async () => {
    const caller = callerFor(t, owner);
    const rotated = await caller.communications.providers.rotateCallbackSecret({ provider: "fake", reason: "rotate" });
    expect((await report(body, token)).status).toBe(401);
    expect((await report(body, rotated.callbackToken)).status).toBe(200);
    token = rotated.callbackToken;
  });

  it("an unlicensed organization's provider settings answer NOT_FOUND", async () => {
    const outsider = await addMember(t, B, "owner");
    await expect(callerFor(t, outsider).communications.providers.list()).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("keeps credentials sealed: the list shows masks only", async () => {
    const list = await callerFor(t, owner).communications.providers.list();
    expect(JSON.stringify(list)).not.toMatch(/callbackSecret|ciphertext/);
    const [row] = await t.admin.execute<{ ciphertext: string }>(sql`select ciphertext from communications.provider_credential where organization_id = ${A} limit 1`);
    expect(row!.ciphertext).toMatch(/^v1\./);
    expect(row!.ciphertext).not.toMatch(/unitCost/);
  });
});

describe("module licence", () => {
  it("notify skips SMS and creates nothing while Communications is unlicensed", async () => {
    const result = await withTenant(t.app, B, (tx) => notify(tx, B, { to: { phone: PHONE }, channels: ["sms"], topic: "x.y", title: "t", dedupeKey: "unlicensed" }));
    expect(result.skipped).toEqual(["sms"]);
    await drainOutbox(t.app, consumers);
    const rows = await t.admin.execute(sql`select 1 from communications.message where organization_id = ${B}`);
    expect(rows).toHaveLength(0);
  });
});
