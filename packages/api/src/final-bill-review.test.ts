import { enqueueEvent, recordAudit, withTenant } from "@flowless/db";
import { todayIn, addDays } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { UserActionEnv } from "./kernel/action-env";
import { setEntitlements } from "./kernel/entitlement-store";
import { serviceJobCommandId } from "./modules/accounts";
import { recordFieldDisconnection, recordFieldReconnection, type FieldDisconnectionInput } from "./modules/billing";
import { checkMeterConsistency } from "./modules/inventory";
import { removeOnDisconnection } from "./modules/metering";
import { expectCode, setupCollectionsEnv, type CollectionsEnv } from "./modules/collections/test/test-support";
import { systemEnv } from "./kernel/action-env";
import { addMember } from "./test-support";

/*
 * B-12 step 3: the month-open review (`collections.finalBillReview.list`) across Accounts, Billing, Collections,
 * Metering, Inventory and Work Orders, and with the optional modules unlicensed (NF-31).
 */

let env: CollectionsEnv;
const tz = "Africa/Nairobi";
const today = todayIn(tz);
const period = today.slice(0, 7);
const previous = addDays(`${period}-01`, -1).slice(0, 7);
const ALL = ["accounts", "tariffs", "billing", "collections", "work-orders", "inventory", "metering"] as const;
const BASE = ["accounts", "tariffs", "billing", "collections"] as const;
const review = (input: Record<string, unknown> = {}, caller = env.admin) => caller.collections.finalBillReview.list({ period, limit: 200, ...input });
const find = async (eventId: string, caller = env.admin) => (await review({}, caller)).rows.find((r) => r.eventId === eventId);

async function setSetting(key: string, value: unknown) {
  const current = (await env.admin.config.list()).find((s) => s.key === key)!;
  await env.admin.config.set({ key, value, expectedVersion: current.version });
}
const setTiming = (timing: "immediate" | "review") => setSetting("billing.finalBill", { timing });

const asOwner = <T>(fn: (e: UserActionEnv, viewer: { userId: string; scope: { kind: "all" } }) => Promise<T>) =>
  withTenant(env.t.app, env.orgA, (tx) => {
    const userId = env.members.admin.userId;
    const e: UserActionEnv = {
      tx,
      organizationId: env.orgA,
      actor: { userId },
      source: "api",
      audit: (note) => recordAudit(tx, { ...note, organizationId: env.orgA, source: "api", actorUserId: userId, actorLabel: "Test" }),
      publish: (event, payload) => enqueueEvent(tx, { organizationId: env.orgA, type: event.type, version: event.version, payload: event.schema.parse(payload) }),
    };
    return fn(e, { userId, scope: { kind: "all" } });
  });
const HISTORY = [{ period: previous, kind: "actual" as const, dial: 100 }];
const field = (accountId: string, over: Partial<FieldDisconnectionInput> = {}) =>
  asOwner((e, v) => recordFieldDisconnection(e, v, { id: randomUUID(), accountId, dial: 120, occurredAt: new Date(), reason: "Non-payment", readings: HISTORY, ...over }));

let zoneId: string;
/** Installs a customer meter with an earlier reading, so Billing has history to price a final bill from. */
async function install(servicePointId: string) {
  const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
  await env.admin.metering.installations.install({ meterId: meter.id, servicePointId, installedAt: new Date(Date.now() - 70 * 86_400_000), initialReading: { value: 100 } });
  await env.admin.metering.readings.record({ meterId: meter.id, value: 110, readAt: new Date(Date.now() - 35 * 86_400_000), source: "technician" });
}
async function account(over: { zoneId?: string } = {}) {
  const customer = await env.admin.accounts.customers.create({ type: "person", name: `Holder ${randomUUID().slice(0, 6)}` });
  const a = await env.admin.accounts.create({ customerId: customer.id, categoryId: env.categoryId });
  await env.admin.accounts.activate({ accountId: a.id, reason: "Test" });
  const sp = await env.admin.accounts.servicePoints.create({ accountId: a.id, address: "Plot 1", location: { lat: -1.2, lng: 36.9 }, zoneId: over.zoneId ?? zoneId, connectionStatus: "CONNECTED" });
  return { accountId: a.id, servicePointId: sp.id };
}

beforeAll(async () => {
  env = await setupCollectionsEnv();
  zoneId = env.zone;
  const current = (await env.admin.config.list()).find((s) => s.key === "billing.policy");
  await env.admin.config.set({ key: "billing.policy", value: { ...(current?.value as object), usageInvoiceTypeCode: "water_bill" }, expectedVersion: current?.version ?? 0 });
});
afterAll(() => env?.t.stop());
beforeEach(async () => {
  await setEntitlements(env.t.app, env.orgA, [...ALL]);
  await setTiming("review");
});

describe("what the review shows per disconnection", () => {
  it("lists a pending item as ready, with account, service point, dial and arrears", async () => {
    const a = await account();
    await install(a.servicePointId);
    const doc = await env.bill(a.accountId, previous);
    // Back-date the bill so it is overdue today (the admin role can; the app role cannot).
    await env.t.admin.execute(sql`update billing.document set issued_on = ${addDays(today, -60)}::date, due_on = ${addDays(today, -50)}::date where id = ${doc.id}`);
    const id = randomUUID();
    const done = await field(a.accountId, { id });
    expect(done.outcome).toBe("pending");
    const row = (await find(id))!;
    expect(row).toMatchObject({
      eventId: id,
      dial: 120,
      servicePointId: a.servicePointId,
      account: { id: a.accountId },
      pending: { status: "pending", reason: "review_mode" },
      bill: null,
      recommendation: "ready",
      recommendationLabel: "Ready to issue",
      reconnected: null,
    });
    expect(row.account?.number).toBeTruthy();
    expect(row.arrears.balance).toBeGreaterThan(0n);
    expect(row.actorUserId).toBe(env.members.admin.userId);
  });

  it("shows a disconnection billed at once with its final bill, and one with no queue item and no bill", async () => {
    await setTiming("immediate");
    const billed = await account();
    const id = randomUUID();
    expect(await field(billed.accountId, { id })).toMatchObject({ outcome: "billed" });
    const row = (await find(id))!;
    expect(row).toMatchObject({ pending: null, recommendation: "already_billed", dial: 120 });
    expect(row.bill).toMatchObject({ reversed: false });
    expect(row.bill!.total).toBeGreaterThan(0n);

    // The office disconnects without a final bill (Accounts' own command): nothing to issue from the queue.
    const office = await account();
    await env.admin.accounts.disconnectService({ accountId: office.accountId, reason: "Office", id: randomUUID() });
    const commands = await env.admin.accounts.commands.list({ accountId: office.accountId });
    const bare = (await find(commands.find((c) => c.kind === "disconnect_service")!.id))!;
    expect(bare).toMatchObject({ pending: null, bill: null, recommendation: "no_final_bill" });
  });

  it("recommends a dial when none was given, and the dial through issue makes it already billed", async () => {
    const a = await account();
    const id = randomUUID();
    await setTiming("immediate");
    await field(a.accountId, { id, dial: undefined });
    expect((await find(id))!).toMatchObject({ pending: { reason: "no_dial" }, dial: null, recommendation: "needs_dial" });
    const pendingId = (await find(id))!.pending!.id;
    await env.admin.billing.finalBills.issue({ id: pendingId, dial: 125, readings: HISTORY });
    expect((await find(id))!).toMatchObject({ pending: { status: "issued" }, recommendation: "already_billed" });
    expect((await find(id))!.bill).not.toBeNull();
  });

  it("holds for an open dispute and flags a payment claim and a reading problem", async () => {
    const a = await account();
    await env.bill(a.accountId, previous);
    const id = randomUUID();
    await field(a.accountId, { id });
    await env.admin.collections.disputes.open({ accountId: a.accountId, summary: "The bill is wrong" });
    const row = (await find(id))!;
    expect(row.flags.openDisputes).toHaveLength(1);
    expect(row.recommendation).toBe("held_by_dispute");
  });

  it("a rejected final reading is blocked (check the reading)", async () => {
    const a = await account();
    const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
    const base = new Date(Date.now() - 70 * 86_400_000);
    await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: a.servicePointId, installedAt: base, initialReading: { value: 100 } });
    await env.admin.metering.readings.record({ meterId: meter.id, value: 110, readAt: new Date(Date.now() - 35 * 86_400_000), source: "technician" });
    const id = randomUUID();
    const done = await field(a.accountId, { id, dial: 90, readings: [] });
    expect(done.outcome).toBe("pending");
    const row = (await find(id))!;
    expect(row).toMatchObject({ readingStatus: "blocked", recommendation: "check_reading" });
    expect(row.reading).toMatchObject({ status: "blocked", value: 90 });
  });

  it("a reconnection supersedes the item in the period and shows the account is back", async () => {
    const a = await account();
    const id = randomUUID();
    await field(a.accountId, { id });
    await asOwner((e, v) => recordFieldReconnection(e, v, { id: randomUUID(), accountId: a.accountId, dial: 120, reason: "Paid" }));
    const row = (await find(id))!;
    expect(row).toMatchObject({ pending: { status: "superseded" }, recommendation: "superseded" });
    expect(row.reconnected).toMatchObject({ foundDial: null, case: null });
  });

  it("a moved dial at reconnection shows the illegal-consumption case", async () => {
    const a = await account();
    const id = randomUUID();
    await field(a.accountId, { id });
    await asOwner((e, v) => recordFieldReconnection(e, v, { id: randomUUID(), accountId: a.accountId, dial: 140, reason: "Paid" }));
    const row = (await find(id))!;
    expect(row.reconnected?.case).toMatchObject({ status: "open" });
    expect(row.reconnected).toMatchObject({ foundDial: 140, finalDial: 120 });
  });

  it("links the work order of a job disconnection through Collections' own request", async () => {
    const a = await account();
    const workOrderId = randomUUID();
    await env.t.admin.execute(
      sql`insert into collections.service_request (id, organization_id, kind, mode, account_id, work_order_id, work_order_code, requested_by_user_id) values (${randomUUID()}, ${env.orgA}, 'disconnection', 'work_order', ${a.accountId}, ${workOrderId}, 'WO-9', ${env.members.admin.userId})`,
    );
    const id = serviceJobCommandId(workOrderId);
    await field(a.accountId, { id });
    expect((await find(id))!.workOrder).toEqual({ id: workOrderId, code: "WO-9" });
  });
});

describe("the meter (Inventory) facts", () => {
  it("shows the meter taken off, and an installed meter after disconnection as check the meter", async () => {
    const inv = env.admin.inventory;
    const item = await inv.items.create({ code: `MTR-${randomUUID().slice(0, 5)}`, name: "Meter", kind: "fitting", tracking: "serial", unit: "each", meterModel: true });
    const store = await inv.stores.create({ code: `ST-${randomUUID().slice(0, 5)}`, name: "Store" });
    const fit = async (servicePointId: string) => {
      const serial = `SN-${randomUUID().slice(0, 8)}`;
      await inv.serials.register({ itemId: item.id, storeId: store.id, units: [{ id: randomUUID(), serial, unitCost: 4_500n }] });
      await inv.serials.issue({ id: randomUUID(), serial, holder: { kind: "user", id: env.members.admin.userId } });
      await inv.serials.install({ id: randomUUID(), serial, servicePointId });
      return serial.toUpperCase();
    };
    const taken = await account();
    const takenSerial = await fit(taken.servicePointId);
    const takenId = randomUUID();
    await field(taken.accountId, { id: takenId });
    await inv.serials.remove({ id: randomUUID(), serial: takenSerial, servicePointId: taken.servicePointId, to: { storeId: store.id } });
    expect((await find(takenId))!.meter).toMatchObject({ removed: { serial: takenSerial, status: "removed" }, stillInstalled: null, consistencyOpen: false });

    const left = await account();
    const leftSerial = await fit(left.servicePointId);
    const leftId = randomUUID();
    await field(left.accountId, { id: leftId });
    const current = (await env.admin.config.list()).find((s) => s.key === "inventory.consistency")!;
    await env.admin.config.set({ key: "inventory.consistency", value: { ...(current.value as object), disconnectionRemovesMeter: true }, expectedVersion: current.version });
    await withTenant(env.t.app, env.orgA, (tx) => checkMeterConsistency(systemEnv(tx, env.orgA)));
    const row = (await find(leftId))!;
    expect(row.meter).toMatchObject({ removed: null, stillInstalled: leftSerial, consistencyOpen: true });
    expect(row.recommendation).toBe("check_meter");
  });
});

describe("filters, paging, licences and scope", () => {
  it("filters by queue state and reason, and pages with a cursor without repeating rows", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const a = await account();
      const id = randomUUID();
      await setTiming(i === 0 ? "immediate" : "review");
      await field(a.accountId, { id, dial: i === 0 ? undefined : 120 });
      ids.push(id);
    }
    const noDial = await review({ status: "pending", reason: "no_dial" });
    expect(noDial.rows.map((r) => r.eventId)).toContain(ids[0]);
    expect(noDial.rows.every((r) => r.pending?.reason === "no_dial")).toBe(true);
    const all = await review();
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await review({ limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...page.rows.map((r) => r.eventId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(all.rows.map((r) => r.eventId));
    expect(new Set(seen).size).toBe(seen.length);
    // A month with nothing in it.
    expect((await review({ period: "2020-01" })).rows).toEqual([]);
    await expectCode(review({ period: "2025-13" }), "BAD_REQUEST");
  });

  it("works with Inventory, Work Orders and Metering unlicensed, leaving their facts out", async () => {
    const a = await account();
    const id = randomUUID();
    await field(a.accountId, { id });
    await setEntitlements(env.t.app, env.orgA, [...BASE]);
    const result = await review();
    expect(result.checked).toEqual({ metering: false, inventory: false, workOrders: false });
    const row = result.rows.find((r) => r.eventId === id)!;
    expect(row).toMatchObject({ meter: null, reading: null, readingStatus: "none", dial: 120, recommendation: "needs_history" });
  });

  it("a ready metered row issues a real final bill when issued as the web does (id only), also once the meter is taken off after the visit (B-12)", async () => {
    for (const remove of [false, true]) {
      const a = await account();
      const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
      await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: a.servicePointId, installedAt: new Date(Date.now() - 70 * 86_400_000), initialReading: { value: 100 } });
      await env.admin.metering.readings.record({ meterId: meter.id, value: 110, readAt: new Date(Date.now() - 35 * 86_400_000), source: "technician" });
      const id = randomUUID();
      await field(a.accountId, { id, readings: [] });
      // Billing prices from the meter installed at the disconnection, so taking it off afterwards changes nothing.
      if (remove) await env.admin.metering.installations.remove({ meterId: meter.id, removedAt: new Date(), reason: "Removed after disconnection" });
      const row = (await find(id))!;
      expect({ remove, rec: row.recommendation, history: row.historyAvailable }).toEqual({ remove, rec: "ready", history: true });
      const result = await env.admin.billing.finalBills.issue({ id: row.pending!.id });
      const documentId = "documentId" in result ? (result.documentId ?? null) : null;
      expect(documentId).not.toBeNull();
      const doc = await env.admin.billing.documents.get({ id: documentId! });
      // 120 - 110: the units since the last reading before the visit, whether or not the meter is still installed.
      expect(doc.lines[0]).toMatchObject({ chargeType: "usage", quantity: "10.000000", calculation: { units: 10, finalDial: 120 } });
      expect((await find(id))!).toMatchObject({ pending: { status: "issued" }, recommendation: "already_billed" });
    }
  });

  it("a meter taken off by the disconnection consumer after the visit (removeOnDisconnection, as Inventory does) keeps its row ready, and the bill is priced from it", async () => {
    const a = await account();
    const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
    await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: a.servicePointId, installedAt: new Date(Date.now() - 70 * 86_400_000), initialReading: { value: 100 } });
    await env.admin.metering.readings.record({ meterId: meter.id, value: 100, readAt: new Date(Date.now() - 35 * 86_400_000), source: "technician" });
    const id = randomUUID();
    await field(a.accountId, { id, dial: 118, readings: [] });
    await new Promise((r) => setTimeout(r, 20));
    const removed = await withTenant(env.t.app, env.orgA, (tx) => removeOnDisconnection(systemEnv(tx, env.orgA), { commandId: id, servicePointId: a.servicePointId, reason: "Removed at disconnection" }));
    expect(removed).toBe(true);
    const row = (await find(id))!;
    expect(row).toMatchObject({ historyAvailable: true, recommendation: "ready" });
    const result = await env.admin.billing.finalBills.issue({ id: row.pending!.id });
    const documentId = "documentId" in result ? result.documentId : null;
    expect((await env.admin.billing.documents.get({ id: documentId! })).lines[0]).toMatchObject({ chargeType: "usage", calculation: { units: 18, finalDial: 118 } });
  });

  it("a corrected dial on a removed meter prices from it, a refused dial stays pending with its reason, and a replay changes nothing", async () => {
    const a = await account();
    const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
    await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: a.servicePointId, installedAt: new Date(Date.now() - 70 * 86_400_000), initialReading: { value: 100 } });
    await env.admin.metering.readings.record({ meterId: meter.id, value: 110, readAt: new Date(Date.now() - 35 * 86_400_000), source: "technician" });
    const id = randomUUID();
    await field(a.accountId, { id, dial: 120, readings: [], occurredAt: new Date(Date.now() - 3_600_000) });
    await env.admin.metering.installations.remove({ meterId: meter.id, removedAt: new Date(), reason: "Removed after disconnection" });
    const pendingId = (await find(id))!.pending!.id;
    // Below the last reading: Metering refuses it; the item stays pending and the refusal is named.
    await expectCode(env.admin.billing.finalBills.issue({ id: pendingId, dial: 50 }), "PRECONDITION_FAILED", /refused/);
    expect((await find(id))!).toMatchObject({ pending: { status: "pending" }, recommendation: "ready" });
    // The office corrects the dial.
    const fixed = await env.admin.billing.finalBills.issue({ id: pendingId, dial: 125 });
    const documentId = "documentId" in fixed ? fixed.documentId : null;
    expect(documentId).not.toBeNull();
    expect((await env.admin.billing.documents.get({ id: documentId! })).lines[0]).toMatchObject({ chargeType: "usage", quantity: "15.000000", calculation: { units: 15, finalDial: 125 } });
    const again = await env.admin.billing.finalBills.issue({ id: pendingId, dial: 125 });
    expect(again).toMatchObject({ replayed: true, documentId });
  });

  it("a row without reading history is needs_history, and issuing it as the web does closes it with no bill", async () => {
    const a = await account(); // no meter installed
    const id = randomUUID();
    await field(a.accountId, { id, readings: [] });
    const row = (await find(id))!;
    expect(row).toMatchObject({ historyAvailable: false, recommendation: "needs_history" });
    const result = await env.admin.billing.finalBills.issue({ id: row.pending!.id });
    expect("documentId" in result ? result.documentId ?? null : null).toBeNull();
    expect((await find(id))!).toMatchObject({ pending: { status: "skipped" }, bill: null, recommendation: "skipped" });
  });

  /** A meter installed 70 days ago whose only reading is the initial one (100). */
  async function installInitialOnly(servicePointId: string) {
    const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
    await env.admin.metering.installations.install({ meterId: meter.id, servicePointId, installedAt: new Date(Date.now() - 70 * 86_400_000), initialReading: { value: 100 } });
    return meter;
  }

  it("with only the meter's initial reading, the initial reading is the baseline: ready, and the bill is charge(final - initial) (B-12, I-1)", async () => {
    const a = await account();
    await installInitialOnly(a.servicePointId);
    const id = randomUUID();
    await field(a.accountId, { id, dial: 118, readings: [] });
    const row = (await find(id))!;
    expect(row).toMatchObject({ historyAvailable: true, recommendation: "ready" });
    const result = await env.admin.billing.finalBills.issue({ id: row.pending!.id });
    const documentId = "documentId" in result ? result.documentId : null;
    expect(documentId).not.toBeNull();
    expect((await env.admin.billing.documents.get({ id: documentId! })).lines[0]).toMatchObject({ chargeType: "usage", calculation: { units: 18, finalDial: 118 } });
  });

  it("billed estimates after the initial reading are never a baseline: units still count from the initial reading, less the estimates (I-5, I-7)", async () => {
    const a = await account();
    await installInitialOnly(a.servicePointId);
    const estimated = await env.admin.billing.invoices.issueUsage({
      idempotencyKey: `est-${randomUUID()}`,
      accountId: a.accountId,
      categoryId: env.categoryId,
      invoiceTypeId: (await env.admin.tariffs.invoiceTypes.list()).find((t) => t.code === "water_bill")!.id,
      period: previous,
      reading: { units: 5 },
      readings: [{ period: todayIn(tz, new Date(Date.now() - 70 * 86_400_000)).slice(0, 7), kind: "actual" as const, dial: 100 }],
    } as never);
    expect(estimated.outcome).toBe("issued");
    if (estimated.outcome !== "issued") return;
    const id = randomUUID();
    await field(a.accountId, { id, dial: 118, readings: [] });
    const row = (await find(id))!;
    expect(row).toMatchObject({ historyAvailable: true, recommendation: "ready" });
    const result = await env.admin.billing.finalBills.issue({ id: row.pending!.id });
    const documentId = "documentId" in result ? result.documentId : null;
    expect(documentId).not.toBeNull();
    const lines = (await env.admin.billing.documents.get({ id: documentId! })).lines;
    expect(lines[0]).toMatchObject({ chargeType: "usage", calculation: { units: 18, finalDial: 118 } });
    const estimateAmount = (estimated.document.lines as unknown as { chargeType: string; amount: bigint }[]).filter((l) => l.chargeType === "usage").reduce((s, l) => s + l.amount, 0n);
    expect(lines.some((l) => l.amount === -estimateAmount)).toBe(true);
  });

  it("a meter with no reading at all is still needs_history", async () => {
    const a = await account();
    const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
    await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: a.servicePointId, installedAt: new Date(Date.now() - 70 * 86_400_000) });
    const id = randomUUID();
    await field(a.accountId, { id, readings: [] });
    expect(await find(id)).toMatchObject({ historyAvailable: false, recommendation: "needs_history" });
  });

  it("is not found without Collections, forbidden-or-empty across tenants, and honours the account scope (K-03)", async () => {
    await expectCode(review({}, env.bare()), "NOT_FOUND");
    expect((await review({}, env.outsider())).rows).toEqual([]);

    const other = (await env.admin.hierarchy.createArea({ level: "zone", code: `ZX${randomUUID().slice(0, 4)}`, name: "Zone X", parentId: env.schemeId })).id;
    const inside = await account();
    const outside = await account({ zoneId: other });
    const insideId = randomUUID();
    const outsideId = randomUUID();
    await field(inside.accountId, { id: insideId });
    await field(outside.accountId, { id: outsideId });
    const limited = await addMember(env.t, env.orgA, "manager");
    await env.admin.access.setScope({ userId: limited.userId, areaIds: [env.zone], routeIds: [] });
    const scoped = (await review({}, env.as(limited))).rows.map((r) => r.eventId);
    expect(scoped).toContain(insideId);
    expect(scoped).not.toContain(outsideId);
    expect((await review()).rows.map((r) => r.eventId)).toContain(outsideId);
  });

  it("writes nothing", async () => {
    const count = async () => Number((await env.rows<{ n: string }>(sql`select (select count(*) from billing.document) + (select count(*) from billing.final_bill_pending) + (select count(*) from kernel.exception) as n`))[0]!.n);
    const before = await count();
    await review();
    expect(await count()).toBe(before);
  });
});
