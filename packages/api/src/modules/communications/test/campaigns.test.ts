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
import { runCampaign } from "../campaigns";
import { fakeSms } from "../providers";

let t: TestDatabase;
let owner: Member;
let clerk: Member;
let token: string;
const A = tenants.a.id;
const B = tenants.b.id;
const ctx = { organizationId: A, withTenant: <T,>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(t.app, A, fn) };

beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, A, "owner");
  clerk = await addMember(t, A, "clerk");
  await addMember(t, B, "owner");
  await setEntitlements(t.app, A, ["communications", "accounts", "tariffs", "billing", "metering"]);
  await setEntitlements(t.app, B, []);
  const caller = callerFor(t, owner);
  token = (await caller.communications.providers.set({ provider: "fake", credentials: { unitCost: 80, currency: "KES" }, expectedVersion: 0, reason: "test" })).callbackToken!;
  await caller.communications.templates.seedDefaults();
});
afterAll(() => t?.stop());
beforeEach(async () => {
  fakeSms.reset();
  await setSetting("communications.triggers", { billReady: { enabled: true }, readingReminder: { enabled: true } });
  await setBalance(1_000_000n);
});

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const rows = (query: ReturnType<typeof sql>) => t.admin.execute<Row>(query);
let n = 0;
async function setBalance(target: bigint) {
  const [b] = await rows(sql`select coalesce(sum(amount),0)::text as b from communications.wallet_ledger where organization_id = ${A} and currency = 'KES'`);
  const delta = target - BigInt(b!.b);
  if (delta !== 0n) await t.admin.execute(sql`insert into communications.wallet_ledger (organization_id, kind, amount, currency, note) values (${A}, 'adjustment', ${delta}, 'KES', ${`test ${++n}`})`);
}
async function setSetting(key: string, value: unknown) {
  const caller = callerFor(t, owner);
  const history = await caller.config.history({ key });
  await caller.config.set({ key, value, expectedVersion: history.length });
}
const run = async () => {
  for (let i = 0; i < 3; i += 1) {
    await drainOutbox(t.app, consumers);
    await runJobs(t.app, jobs, { batch: 50 });
  }
};

let phoneN = 0;
const nextPhone = () => `07${String(20_000_000 + ++phoneN * 7)}`;
const msisdn = (phone: string) => `254${phone.slice(1)}`;

async function person(phone: string | null) {
  const caller = callerFor(t, owner);
  const c = await caller.accounts.customers.create({ type: "person", name: `Customer ${++n}`, contacts: phone ? [{ channel: "phone", value: phone, isPrimary: true }] : [] });
  return caller.accounts.create({ customerId: c.id });
}

interface BillSpec {
  phone: string | null;
  /** false: the cycle has no invoice for this account (excluded). */
  invoice?: boolean;
  /** The invoice type of the document (default: a type Tariffs does not know). */
  typeId?: string;
}
/** A billing cycle with its expected accounts and invoices, written the way Billing's own tables hold them. */
async function billCycle(specs: BillSpec[]) {
  const cycle = randomUUID();
  const accounts: { id: string; phone: string | null; invoiceId: string | null; typeId: string }[] = [];
  for (const spec of specs) {
    const account = await person(spec.phone);
    accounts.push({ id: account.id, phone: spec.phone, invoiceId: spec.invoice === false ? null : randomUUID(), typeId: spec.typeId ?? randomUUID() });
  }
  await t.admin.transaction(async (tx) => {
    await tx.execute(sql`insert into billing.cycle (id, organization_id, period, cycle_date, route_id) values (${cycle}, ${A}, '2026-10', ${`2026-10-${10 + (n % 15)}`}, ${randomUUID()})`);
    await tx.execute(sql`insert into billing.cycle_event (organization_id, cycle_id, seq, from_state, to_state, kind) values (${A}, ${cycle}, 1, null, 'open', 'open')`);
    for (const a of accounts) {
      await tx.execute(sql`insert into billing.cycle_account (organization_id, cycle_id, account_id, expected, reason) values (${A}, ${cycle}, ${a.id}, true, 'eligible')`);
      if (a.invoiceId) {
        const seq = ++n + 1000;
        await tx.execute(sql`insert into billing.document (id, organization_id, kind, invoice_type_id, number, number_sequence, account_id, currency, total, line_count, issued_on, idempotency_key)
          values (${a.invoiceId}, ${A}, 'invoice', ${a.typeId}, ${`INV-${seq}`}, ${seq}, ${a.id}, 'KES', 150, 1, '2026-10-31', ${`camp-${a.invoiceId}`})`);
        await tx.execute(sql`insert into billing.document_line (organization_id, document_id, position, line_type, description, amount, charge_item_amount_id) values (${A}, ${a.invoiceId}, 0, 'standing', 'Standing', 150, ${randomUUID()})`);
        await tx.execute(sql`insert into billing.cycle_outcome (organization_id, cycle_id, account_id, outcome, document_id, amount) values (${A}, ${cycle}, ${a.id}, 'billed', ${a.invoiceId}, 150)`);
      } else {
        await tx.execute(sql`insert into billing.cycle_outcome (organization_id, cycle_id, account_id, outcome, reason) values (${A}, ${cycle}, ${a.id}, 'excluded', 'Not billed yet')`);
      }
    }
  });
  return { cycle, accounts };
}

async function invoiceTypes() {
  const out: Record<string, string> = {};
  for (const code of ["usage", "materials", "penalty"]) {
    await t.admin.execute(sql`insert into tariffs.invoice_type (organization_id, code, name, applies_to) values (${A}, ${code}, ${code}, 'account') on conflict (organization_id, code) do nothing`);
    out[code] = (await rows(sql`select id from tariffs.invoice_type where organization_id = ${A} and code = ${code}`))[0]!.id;
  }
  return out as Record<"usage" | "materials" | "penalty", string>;
}

const create = (cycleId: string, name = "November bills") => callerFor(t, owner).communications.campaigns.create({ kind: "bill_ready", name, cycleId });
const view = (campaignId: string, input: Record<string, unknown> = {}) => callerFor(t, owner).communications.campaigns.get({ campaignId, ...input });
const messagesFor = (invoiceIds: string[]) => rows(sql`select * from communications.message where organization_id = ${A} and subject_type = 'invoice' and subject_ref in (${sql.join(invoiceIds.map((i) => sql`${i}`), sql`, `)})`);
const reasons = (v: Awaited<ReturnType<typeof view>>) => Object.fromEntries(v.unreached.map((u) => [u.accountId, u.reason]));

describe("bill campaign (N-03)", () => {
  it("counts expected, generated, sent and delivered and lists every account without a message, with its reason", async () => {
    const caller = callerFor(t, owner);
    const okPhone = nextPhone();
    const optedOut = nextPhone();
    const { cycle, accounts } = await billCycle([{ phone: okPhone }, { phone: null }, { phone: optedOut }, { phone: nextPhone(), invoice: false }, { phone: nextPhone() }]);
    const [a1, a2, a3, a4, a5] = accounts as [(typeof accounts)[number], (typeof accounts)[number], (typeof accounts)[number], (typeof accounts)[number], (typeof accounts)[number]];
    await caller.communications.optOuts.add({ channel: "sms", address: optedOut, reason: "asked" });

    const created = await create(cycle);
    expect(created).toMatchObject({ kind: "bill_ready", expected: 5 });
    // Before a run: nothing is sent; the account with no invoice is not yet generated.
    const before = await view(created.id);
    expect(before.counts).toMatchObject({ expected: 5, generated: 0, sent: 0, delivered: 0, failed: 0, unreached: 5 });
    expect(reasons(before)[a4.id]).toBe("not_yet_generated");
    expect(reasons(before)[a1.id]).toBe("not_run");

    expect(await caller.communications.campaigns.run({ campaignId: created.id })).toEqual({ queued: true });
    await run();
    const after = await view(created.id);
    expect(after.campaign.status).toBe("completed");
    expect(after.counts).toMatchObject({ expected: 5, generated: 2, sent: 2, delivered: 0, failed: 0, unreached: 3 });
    expect(reasons(after)).toEqual({ [a2.id]: "no_phone", [a3.id]: "opted_out", [a4.id]: "not_yet_generated" });
    expect(after.unreached.find((u) => u.accountId === a2.id)).toMatchObject({ accountNumber: expect.any(String), customerName: expect.any(String) });
    expect(fakeSms.sent.map((s) => s.to).sort()).toEqual([msisdn(okPhone), msisdn(a5.phone!)].sort());

    // A delivery report moves one message to delivered.
    const ref = fakeSms.sent.find((s) => s.to === msisdn(okPhone))!.providerReference;
    await receiveCallback(t.app, { provider: "fake", token, kind: "delivery", rawBody: JSON.stringify({ id: ref, status: "delivered" }), headers: {} });
    await run();
    expect((await view(created.id)).counts).toMatchObject({ generated: 2, sent: 2, delivered: 1 });
    expect(await caller.communications.campaigns.list()).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.id, kind: "bill_ready", status: "completed", expected: 5 })]));
    // Paging the list of unreached accounts.
    const page = await view(created.id, { limit: 1, offset: 1 });
    expect(page.unreached).toHaveLength(1);
    expect(page.counts.unreached).toBe(3);
    // Fallback entries carry the campaign.
    const fb = await rows(sql`select campaign_id, reason from communications.fallback_queue where organization_id = ${A} and subject_ref = ${a2.invoiceId!}`);
    expect(fb).toEqual([{ campaign_id: created.id, reason: "no_phone" }]);
  });

  it("never sends twice: a re-run, the bill-ready trigger and a second campaign over the same cycle add nothing", async () => {
    const caller = callerFor(t, owner);
    const { cycle, accounts } = await billCycle([{ phone: nextPhone() }, { phone: nextPhone() }, { phone: nextPhone() }]);
    const ids = accounts.map((a) => a.invoiceId!);
    const created = await create(cycle);
    await caller.communications.campaigns.run({ campaignId: created.id });
    await run();
    expect(await messagesFor(ids)).toHaveLength(3);
    expect(fakeSms.sent).toHaveLength(3);

    await caller.communications.campaigns.run({ campaignId: created.id });
    await run();
    expect(await messagesFor(ids)).toHaveLength(3);
    expect(fakeSms.sent).toHaveLength(3);
    expect((await view(created.id)).campaign.status).toBe("completed");

    // The trigger's event for the same invoice finds the message already there.
    const first = accounts[0]!;
    await withTenant(t.app, A, (tx) =>
      enqueueEvent(tx, { organizationId: A, type: "billing.document_issued", version: 1, payload: { documentId: first.invoiceId, number: "INV-1", accountId: first.id, invoiceTypeId: randomUUID(), currency: "KES", total: "150", issuedOn: "2026-10-31", dueOn: null, periodFrom: null, periodTo: null, issuedByUserId: null, kind: "invoice", relatedDocumentId: null, replacesDocumentId: null } }),
    );
    await run();
    const second = await create(cycle, "Same cycle again");
    await caller.communications.campaigns.run({ campaignId: second.id });
    await run();
    expect(await messagesFor(ids)).toHaveLength(3);
    expect(fakeSms.sent).toHaveLength(3);
    expect((await view(second.id)).counts).toMatchObject({ expected: 3, generated: 3, sent: 3 });
  });

  it("after a partial failure, a re-run finishes the rest and sends nothing twice", async () => {
    const { cycle, accounts } = await billCycle([{ phone: nextPhone() }, { phone: nextPhone() }, { phone: nextPhone() }, { phone: nextPhone() }]);
    const ids = accounts.map((a) => a.invoiceId!);
    const created = await create(cycle);
    await expect(
      runCampaign(ctx, created.id, {
        chunkSize: 1,
        afterChunk: (i) => {
          if (i === 1) throw new Error("worker crashed");
        },
      }),
    ).rejects.toThrow("worker crashed");
    expect(await messagesFor(ids)).toHaveLength(2); // two chunks committed
    const midway = await view(created.id);
    expect(midway.counts).toMatchObject({ generated: 2, unreached: 2 });
    expect(midway.unreached.every((u) => u.reason === "not_run")).toBe(true);

    const summary = await runCampaign(ctx, created.id, { chunkSize: 1 });
    expect(summary).toMatchObject({ requested: 2, existing: 2 });
    await run();
    expect(await messagesFor(ids)).toHaveLength(4);
    expect(fakeSms.sent).toHaveLength(4);
    expect(new Set(fakeSms.sent.map((s) => s.to)).size).toBe(4);
    expect((await view(created.id)).counts).toMatchObject({ expected: 4, generated: 4, sent: 4, unreached: 0 });
  });

  it("two runs at the same time send each message once", async () => {
    const { cycle, accounts } = await billCycle(Array.from({ length: 6 }, () => ({ phone: nextPhone() })));
    const ids = accounts.map((a) => a.invoiceId!);
    const created = await create(cycle);
    const results = await Promise.all([runCampaign(ctx, created.id, { chunkSize: 2 }), runCampaign(ctx, created.id, { chunkSize: 2 }), runCampaign(ctx, created.id, { chunkSize: 3 })]);
    expect(results.reduce((s, r) => s + r.requested, 0)).toBe(6);
    expect(await messagesFor(ids)).toHaveLength(6);
    await run();
    expect(fakeSms.sent).toHaveLength(6);
    expect(new Set(fakeSms.sent.map((s) => s.messageId)).size).toBe(6);
  });

  it("lists failed and held messages with their reasons, and a re-run does not resend a failed one", async () => {
    const bad = nextPhone();
    const good = nextPhone();
    const { cycle, accounts } = await billCycle([{ phone: bad }, { phone: good }]);
    fakeSms.behavior = (to) => (to === msisdn(bad) ? "reject_permanent" : "accept");
    const created = await create(cycle);
    await callerFor(t, owner).communications.campaigns.run({ campaignId: created.id });
    await run();
    let v = await view(created.id);
    expect(v.counts).toMatchObject({ generated: 2, sent: 1, failed: 1 });
    expect(reasons(v)).toEqual({ [accounts[0]!.id]: "failed" });
    expect(v.unreached[0]!.messageId).toEqual(expect.any(String));
    await callerFor(t, owner).communications.campaigns.run({ campaignId: created.id });
    await run();
    expect(fakeSms.sent).toHaveLength(1);
    v = await view(created.id);
    expect(v.counts).toMatchObject({ generated: 2, failed: 1 });

    // An empty wallet holds the messages; the view says so.
    await setBalance(0n);
    fakeSms.reset();
    const held = await billCycle([{ phone: nextPhone() }, { phone: nextPhone() }]);
    const heldCampaign = await create(held.cycle, "Held");
    await callerFor(t, owner).communications.campaigns.run({ campaignId: heldCampaign.id });
    await run();
    v = await view(heldCampaign.id);
    expect(v.counts).toMatchObject({ generated: 2, queued: 2, sent: 0 });
    expect(Object.values(reasons(v))).toEqual(["wallet_hold", "wallet_hold"]);
    expect(fakeSms.sent).toHaveLength(0);
  });

  it("respects the trigger switch and says why", async () => {
    const { cycle, accounts } = await billCycle([{ phone: nextPhone() }, { phone: nextPhone() }]);
    await setSetting("communications.triggers", { billReady: { enabled: false }, readingReminder: { enabled: true } });
    const created = await create(cycle);
    await callerFor(t, owner).communications.campaigns.run({ campaignId: created.id });
    await run();
    const v = await view(created.id);
    expect(v.counts).toMatchObject({ expected: 2, generated: 0 });
    expect(Object.values(reasons(v))).toEqual(["trigger_disabled", "trigger_disabled"]);
    expect(await messagesFor(accounts.map((a) => a.invoiceId!))).toHaveLength(0);
  });

  it("skips invoice types switched off (materials by default) without counting them as expected, failed or missing (N-01)", async () => {
    const types = await invoiceTypes();
    const { cycle, accounts } = await billCycle([{ phone: nextPhone(), typeId: types.usage }, { phone: nextPhone(), typeId: types.materials }, { phone: nextPhone(), typeId: types.penalty }]);
    const [monthly, materials, penalty] = accounts as [(typeof accounts)[number], (typeof accounts)[number], (typeof accounts)[number]];
    const caller = callerFor(t, owner);
    const created = await create(cycle);
    expect(created.expected).toBe(3);
    await caller.communications.campaigns.run({ campaignId: created.id });
    await run();
    let v = await view(created.id);
    expect(v.campaign.status).toBe("completed");
    expect(v.counts).toMatchObject({ expected: 3, generated: 2, skippedInvoiceType: 1, unreached: 0 });
    expect(v.unreached).toEqual([]);
    expect(await messagesFor([monthly.invoiceId!, penalty.invoiceId!])).toHaveLength(2);
    expect(await messagesFor([materials.invoiceId!])).toHaveLength(0);
    expect(await rows(sql`select 1 from communications.fallback_queue where organization_id = ${A} and subject_ref = ${materials.invoiceId!}`)).toHaveLength(0);
    // The run's own summary and a re-run: skipped, nothing sent twice.
    const summary = await runCampaign(ctx, created.id);
    expect(summary).toMatchObject({ requested: 0, existing: 2, skippedInvoiceType: 1 });

    // The organization turns materials on and the penalty type off: the rule follows the setting as it is now.
    await setSetting("communications.triggers", { billReady: { enabled: true, invoiceTypes: { materials: true, penalty: false } }, readingReminder: { enabled: true } });
    const second = await create(cycle, "Second");
    await caller.communications.campaigns.run({ campaignId: second.id });
    await run();
    v = await view(second.id);
    expect(v.counts).toMatchObject({ expected: 3, generated: 3, skippedInvoiceType: 0 });
    expect(await messagesFor([materials.invoiceId!])).toHaveLength(1);
    // The penalty message already exists, so it still counts; nothing is unreached.
    expect(v.unreached).toEqual([]);
  });

  it("a cancelled campaign cannot run; permissions and licences are enforced", async () => {
    const caller = callerFor(t, owner);
    const { cycle } = await billCycle([{ phone: nextPhone() }]);
    const created = await create(cycle);
    expect(await caller.communications.campaigns.cancel({ campaignId: created.id })).toEqual({ status: "cancelled" });
    await expect(caller.communications.campaigns.run({ campaignId: created.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect((await runCampaign(ctx, created.id)).skippedReason).toMatch(/cancelled/);
    await expect(callerFor(t, clerk).communications.campaigns.create({ kind: "bill_ready", name: "x", cycleId: cycle })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.communications.campaigns.create({ kind: "bill_ready", name: "x", cycleId: randomUUID() })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller.communications.campaigns.get({ campaignId: randomUUID() })).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Another organization cannot see it, and an unlicensed one gets nothing.
    const other = callerFor(t, await addMember(t, B, "admin"));
    await expect(other.communications.campaigns.get({ campaignId: created.id })).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Without Billing the campaign cannot be prepared; the module still answers.
    await setEntitlements(t.app, A, ["communications", "accounts", "tariffs", "metering"]);
    try {
      await expect(create(cycle)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    } finally {
      await setEntitlements(t.app, A, ["communications", "accounts", "tariffs", "billing", "metering"]);
    }
  });
});

describe("reading-reminder campaign (N-03, N-06)", () => {
  it("reminds the accounts still to read, lists the rest with a reason, and shares its key with the route job", async () => {
    const caller = callerFor(t, owner);
    const route = randomUUID();
    const cycleDate = "2026-11-30";
    const snapshot = randomUUID();
    const members = [] as { accountId: string; sp: string; phone: string | null }[];
    for (const phone of [nextPhone(), nextPhone(), null]) members.push({ accountId: (await person(phone)).id, sp: randomUUID(), phone });
    await t.admin.execute(sql`insert into metering.eligibility_snapshot (id, organization_id, route_id, cycle_date, source) values (${snapshot}, ${A}, ${route}, ${cycleDate}, 'web')`);
    for (const m of members) {
      await t.admin.execute(sql`insert into metering.eligibility_row (organization_id, snapshot_id, account_id, service_point_id, route_id, eligible, reason) values (${A}, ${snapshot}, ${m.accountId}, ${m.sp}, ${route}, true, 'eligible')`);
    }
    // One of them was already read this cycle.
    const read = members[1]!;
    await t.admin.execute(sql`insert into metering.read_attempt (organization_id, service_point_id, account_id, cycle_date, outcome, source, attempted_at, fingerprint) values (${A}, ${read.sp}, ${read.accountId}, ${cycleDate}, 'read_ok', 'web', now(), ${randomUUID()})`);

    const created = await caller.communications.campaigns.create({ kind: "reading_reminder", name: "Route reminders", routeId: route, cycleDate });
    expect(created.expected).toBe(3);
    await caller.communications.campaigns.run({ campaignId: created.id });
    await run();
    const v = await view(created.id);
    expect(v.counts).toMatchObject({ expected: 3, generated: 1, sent: 1, unreached: 2 });
    expect(reasons(v)).toEqual({ [read.accountId]: "already_read", [members[2]!.accountId]: "no_phone" });
    expect(fakeSms.sent).toHaveLength(1);

    // The route job and a re-run find the message already there.
    await caller.communications.campaigns.run({ campaignId: created.id });
    await caller.communications.reminders.requestForRoute({ routeId: route, cycleDate });
    await run();
    expect(fakeSms.sent).toHaveLength(1);
    expect((await rows(sql`select count(*)::int as n from communications.message where organization_id = ${A} and subject_type = 'reading_reminder' and subject_ref like ${`${members[0]!.sp}%`}`))[0]!.n).toBe(1);
  });
});
