import { withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

process.env.COMMUNICATIONS_CREDENTIALS_KEY = randomBytes(32).toString("base64");

import { setEntitlements } from "../../../kernel/entitlement-store";
import { drainOutbox, replayEvents } from "../../../kernel/events";
import { runJobs } from "../../../kernel/jobs";
import { notify } from "../../../kernel/notification-store";
import { addMember, callerFor, type Member } from "../../../test-support";
import { consumers, jobs } from "../../../wiring";
import { receiveCallback } from "../callbacks";
import { notificationRequestedConsumer } from "../consume";
import { fakeSms } from "../providers";
import { JOB_ASSIGNED_TEMPLATE } from "../templates";

// Staff notices by SMS (K-07, N-07, W-02): the number looked up from the member, a built-in default text,
// and exceptions per member and reason where a customer would get a fallback entry.

let t: TestDatabase;
let owner: Member;
let clerk: Member;
let token: string;
const A = tenants.a.id;
const MSISDN = "254712345678";

beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, A, "owner");
  clerk = await addMember(t, A, "clerk");
  await setEntitlements(t.app, A, ["gis", "work-orders", "communications"]);
  const set = await callerFor(t, owner).communications.providers.set({ provider: "fake", credentials: { unitCost: 80, currency: "KES" }, expectedVersion: 0, reason: "test" });
  token = set.callbackToken!;
});
afterAll(() => t?.stop());

let n = 0;
const topUp = (amount: bigint) =>
  t.admin.execute(sql`insert into communications.wallet_ledger (organization_id, kind, amount, currency, reference) values (${A}, 'top_up', ${amount}, 'KES', ${`staff-${++n}`})`);
beforeEach(async () => {
  fakeSms.reset();
  await topUp(10_000n);
});
afterEach(async () => {
  await t.admin.execute(sql`delete from kernel.job where organization_id = ${A}`);
  await t.admin.execute(sql`delete from kernel.exception where organization_id = ${A}`);
  await t.admin.execute(sql`delete from communications.template_version where organization_id = ${A}`);
  await t.admin.execute(sql`delete from communications.template where organization_id = ${A}`);
});

/** A technician, with a number unless told otherwise. */
async function staff(phone: string | null = "0712345678") {
  const m = await addMember(t, A, "technician");
  if (phone) await callerFor(t, m).access.setMyPhone({ phone });
  return m;
}
async function tell(m: Member, key: string = randomUUID()) {
  await withTenant(t.app, A, (tx) =>
    notify(tx, A, { to: { userId: m.userId }, channels: ["sms"], topic: JOB_ASSIGNED_TEMPLATE, title: "Assigned", data: { code: "WO-1", title: "Fix the valve" }, dedupeKey: key }),
  );
  return key;
}
const run = async () => {
  await drainOutbox(t.app, consumers);
  return runJobs(t.app, jobs, { batch: 50 });
};
const messages = (m: Member) => t.admin.execute<Record<string, any>>(sql`select * from communications.message where organization_id = ${A} and recipient_user_id = ${m.userId} order by created_at`); // eslint-disable-line @typescript-eslint/no-explicit-any
const open = () =>
  t.admin.execute<{ dedupe_key: string; owner_user_id: string; occurrences: number; subject_kind: string; subject_ref: string; title: string; detail: string }>(
    sql`select dedupe_key, owner_user_id, occurrences, subject_kind, subject_ref, title, detail from kernel.exception where organization_id = ${A} and status <> 'resolved' order by dedupe_key`,
  );
const fallbackCount = async () => (await t.admin.execute<{ n: number }>(sql`select count(*)::int as n from communications.fallback_queue where organization_id = ${A}`))[0]!.n;
const report = (id: string, status: "delivered" | "failed") => receiveCallback(t.app, { provider: "fake", token, kind: "delivery", rawBody: JSON.stringify({ id, status }), headers: {} });

describe("staff SMS (K-07, N-07)", () => {
  it("sends a job assignment to the member's number with the built-in text, and hides the number from message reads", async () => {
    const tech = await staff();
    const dispatcher = await addMember(t, A, "supervisor");
    const settings = callerFor(t, owner).config;
    await settings.set({ key: "work-orders.notifications", value: { sms: true }, expectedVersion: 0 });
    const hierarchy = callerFor(t, owner).hierarchy;
    const scheme = await hierarchy.createArea({ level: "scheme", code: "SMS", name: "Scheme" });
    const job = await callerFor(t, dispatcher).workOrders.create({
      title: "Survey the line",
      kind: "survey",
      areaId: scheme.id,
      location: { latitude: -1.28, longitude: 36.8 },
      assigneeId: tech.userId,
    });
    await run();
    expect(fakeSms.sent).toEqual([expect.objectContaining({ to: MSISDN, body: `Job ${job.code} is assigned to you: Survey the line` })]);
    const [msg] = await messages(tech);
    expect(msg).toMatchObject({ status: "submitted", purpose: "alert", account_id: null, template_key: JOB_ASSIGNED_TEMPLATE });
    expect(await open()).toEqual([]);

    const reads = callerFor(t, clerk).communications;
    const listed = (await reads.messages.list()).find((m) => m.id === msg!.id)!;
    expect(listed).toMatchObject({ recipient: "staff member", recipientUserId: tech.userId });
    const one = await reads.messages.get({ messageId: msg!.id as string });
    const ledger = await reads.wallet.ledger();
    expect(JSON.stringify([listed, one, ledger], (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))).not.toContain("712345678");
  });

  it("makes one message however often the same notice is delivered", async () => {
    const tech = await staff("0722000001");
    const key = await tell(tech);
    await tell(tech, key);
    await run();
    await replayEvents(t.app, notificationRequestedConsumer as never, { organizationId: A });
    await run();
    expect(await messages(tech)).toHaveLength(1);
    expect(fakeSms.sent).toHaveLength(1);
  });

  it("without a number: one exception per member, no fallback entry, closed when a number is saved", async () => {
    const tech = await staff(null);
    const before = await fallbackCount();
    await tell(tech);
    await tell(tech);
    await run();
    expect(await messages(tech)).toHaveLength(0);
    expect(await fallbackCount()).toBe(before);
    expect(await open()).toEqual([
      expect.objectContaining({ dedupe_key: `staff_sms:${tech.userId}:no_phone`, owner_user_id: owner.userId, occurrences: 2, subject_kind: "member", subject_ref: tech.userId }),
    ]);
    await callerFor(t, owner).access.setPhone({ userId: tech.userId, phone: "0722000002" });
    expect(await open()).toEqual([]);
  });

  it("uses the organization's saved text, and respects one that was switched off", async () => {
    const tech = await staff("0722000003");
    const templates = callerFor(t, owner).communications.templates;
    await templates.seedDefaults();
    expect((await templates.list()).filter((x) => x.key === JOB_ASSIGNED_TEMPLATE).map((x) => x.language).sort()).toEqual(["en", "sw"]);
    const en = (await templates.list()).find((x) => x.key === JOB_ASSIGNED_TEMPLATE && x.language === "en")!;
    const saved = await templates.save({ key: JOB_ASSIGNED_TEMPLATE, language: "en", body: "New job {{code}}", expectedVersion: en.version });
    await tell(tech);
    await run();
    expect(fakeSms.sent.at(-1)!.body).toBe("New job WO-1");

    await templates.save({ key: JOB_ASSIGNED_TEMPLATE, language: "en", body: "New job {{code}}", active: false, expectedVersion: saved.version });
    const sw = (await templates.list()).find((x) => x.key === JOB_ASSIGNED_TEMPLATE && x.language === "sw")!;
    await templates.save({ key: JOB_ASSIGNED_TEMPLATE, language: "sw", body: sw.body, active: false, expectedVersion: sw.version });
    await tell(tech);
    await run();
    expect(await messages(tech)).toHaveLength(1);
    expect(await open()).toEqual([expect.objectContaining({ dedupe_key: `staff_sms:${tech.userId}:no_template` })]);
  });

  it("honours an opt-out, before and after queueing, without a fallback entry", async () => {
    const tech = await staff("0722000004");
    const optOuts = callerFor(t, owner).communications.optOuts;
    const before = await fallbackCount();
    await optOuts.add({ address: "0722000004" });
    await tell(tech);
    await run();
    expect(await messages(tech)).toHaveLength(0);

    await optOuts.lift({ address: "0722000004" });
    await tell(tech);
    await drainOutbox(t.app, consumers); // queued, not yet sent
    await optOuts.add({ address: "0722000004" });
    await runJobs(t.app, jobs, { batch: 50 });
    expect((await messages(tech))[0]).toMatchObject({ status: "failed" });
    expect(fakeSms.sent).toHaveLength(0);
    expect(await fallbackCount()).toBe(before);
    expect(await open()).toEqual([expect.objectContaining({ dedupe_key: `staff_sms:${tech.userId}:opted_out`, occurrences: 2 })]);

    await optOuts.lift({ address: "0722000004" });
    await tell(tech);
    await run();
    expect(fakeSms.sent).toHaveLength(1);
    expect(await open()).toEqual([]);
  });

  it("with an empty wallet holds the message under the organization's wallet exception", async () => {
    const tech = await staff("0722000005");
    await t.admin.execute(
      sql`insert into communications.wallet_ledger (organization_id, kind, amount, currency, reference)
          select ${A}, 'adjustment', -sum(amount), 'KES', ${`drain-${++n}`} from communications.wallet_ledger where organization_id = ${A}`,
    );
    await tell(tech);
    await run();
    expect((await messages(tech))[0]).toMatchObject({ status: "queued" });
    expect(await open()).toEqual([expect.objectContaining({ dedupe_key: "communications.hold:wallet" })]);
  });

  it("a final failure is the member's exception, without the number, closed only by a delivery", async () => {
    const tech = await staff("0722000006");
    const before = await fallbackCount();
    fakeSms.behavior = () => "reject_permanent";
    await tell(tech);
    await run();
    expect((await messages(tech))[0]).toMatchObject({ status: "failed" });
    expect(await fallbackCount()).toBe(before);
    const key = `staff_sms:${tech.userId}:delivery_failed`;
    const [raised] = await open();
    expect(await open()).toHaveLength(1);
    expect(raised).toMatchObject({ dedupe_key: key, subject_ref: tech.userId });
    expect(`${raised!.title} ${raised!.detail}`).not.toContain("722000006");

    fakeSms.behavior = () => "accept";
    await tell(tech);
    await run();
    expect((await open()).map((e) => e.dedupe_key)).toEqual([key]);
    const reference = (await messages(tech)).at(-1)!.provider_reference as string;
    await report(reference, "delivered");
    await run();
    expect(await open()).toEqual([]);
  });
});
