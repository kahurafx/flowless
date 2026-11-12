import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { drainOutbox } from "../../../kernel/events";
import { addMember, callerFor, type Member } from "../../../test-support";
import { consumers } from "../../../wiring";
import { sweepLowStock } from "../index";

let t: TestDatabase;
let owner: Member;
let ownerB: Member;
let supervisor: Member;
let clerk: Member;
const A = tenants.a.id;
const B = tenants.b.id;

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const rows = (query: ReturnType<typeof sql>) => t.admin.execute<Row>(query);
const inv = () => callerFor(t, owner).inventory;
const err = async (p: Promise<unknown>) => p.then(() => ({ code: "OK", message: "" }), (e: { code?: string; message?: string }) => ({ code: e.code ?? "ERROR", message: e.message ?? "" }));

const CREW1 = randomUUID();
const CREW2 = randomUUID();
let n = 0;
const code = (p: string) => `${p}-${++n}-${randomUUID().slice(0, 4)}`;

async function newItem(over: Record<string, unknown> = {}) {
  return inv().items.create({ code: code("IT"), name: "Item", kind: "consumable", unit: "drum", ...over } as never);
}
async function newStore(name = "Store") {
  return inv().stores.create({ code: code("ST"), name });
}
async function stocked(qty: string, cost: bigint, over: Record<string, unknown> = {}) {
  const item = await newItem(over);
  const store = await newStore();
  await inv().stock.receive({ id: randomUUID(), itemId: item.id, storeId: store.id, quantity: qty, unitCost: cost });
  return { item, store };
}
const custodyOf = async (itemId: string, holder: { kind: "crew" | "user"; id: string }) => (await inv().stock.custody({ itemId, holder }))[0]?.quantity ?? "0.000";
const onHand = async (itemId: string, storeId: string) => (await inv().stock.onHand({ itemId, storeId }))[0]?.quantity ?? "0.000";

beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, A, "owner");
  ownerB = await addMember(t, B, "owner");
  supervisor = await addMember(t, A, "supervisor");
  clerk = await addMember(t, A, "clerk");
});
afterAll(() => t?.stop());
// Inventory alone: it must work with Work Orders and Billing unlicensed.
beforeEach(async () => {
  await setEntitlements(t.app, A, ["inventory"]);
  await setEntitlements(t.app, B, ["inventory"]);
});

describe("items and stores (I-01)", () => {
  it("creates items and stores, refuses a duplicate code, keeps identity fixed and audits changes", async () => {
    const item = await newItem({ reorderLevel: "2.5" });
    expect(item.reorderLevel).toBe("2.500");
    expect((await err(inv().items.create({ code: item.code, name: "Again", kind: "fitting", unit: "each" }))).code).toBe("CONFLICT");
    const updated = await inv().items.update({ id: item.id, name: "Renamed", reorderLevel: null });
    expect(updated.name).toBe("Renamed");
    expect(updated.reorderLevel).toBeNull();
    // unit, kind and tracking are not in the update input and the database grants no UPDATE on them
    expect(await rows(sql`select count(*)::int as n from kernel.audit_log where organization_id = ${A} and action in ('inventory.item_create', 'inventory.item_update') and subject_id = ${item.id}`)).toEqual([{ n: 2 }]);
    const store = await newStore("Main");
    expect((await inv().stores.list()).map((s) => s.id)).toContain(store.id);
    expect((await err(inv().stores.create({ code: store.code, name: "Dup" }))).code).toBe("CONFLICT");
    expect((await err(inv().items.create({ code: code("M"), name: "Meter", kind: "fitting", unit: "each", meterModel: true }))).code).toBe("BAD_REQUEST");
  });
});

describe("stock movements (I-01)", () => {
  it("shares one drum across holders: each holder's custody is its own and partial", async () => {
    const { item, store } = await stocked("1", 10_000n);
    const issue = (crew: string, qty: string) => inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "crew", id: crew }, quantity: qty });
    await issue(CREW1, "0.600");
    await issue(CREW2, "0.400");
    expect(await onHand(item.id, store.id)).toBe("0.000");
    const wo = randomUUID();
    await inv().stock.consume({ id: randomUUID(), itemId: item.id, from: { holder: { kind: "crew", id: CREW1 } }, quantity: "0.250", workOrderId: wo });
    await inv().stock.consume({ id: randomUUID(), itemId: item.id, from: { holder: { kind: "crew", id: CREW2 } }, quantity: "0.400", workOrderId: wo });
    expect(await custodyOf(item.id, { kind: "crew", id: CREW1 })).toBe("0.350");
    expect(await custodyOf(item.id, { kind: "crew", id: CREW2 })).toBe("0.000");
    // Crew 2 cannot draw on crew 1's share, and crew 1 cannot over-draw its own.
    expect((await err(inv().stock.consume({ id: randomUUID(), itemId: item.id, from: { holder: { kind: "crew", id: CREW2 } }, quantity: "0.001" }))).code).toBe("PRECONDITION_FAILED");
    expect((await err(inv().stock.consume({ id: randomUUID(), itemId: item.id, from: { holder: { kind: "crew", id: CREW1 } }, quantity: "0.351" }))).code).toBe("PRECONDITION_FAILED");
    // What was left comes back to the store, and the job's consumption is listed.
    await inv().stock.returnFromHolder({ id: randomUUID(), itemId: item.id, holder: { kind: "crew", id: CREW1 }, storeId: store.id, quantity: "0.350" });
    expect(await onHand(item.id, store.id)).toBe("0.350");
    const forJob = await inv().stock.movements({ workOrderId: wo });
    expect(forJob.map((m) => m.kind)).toEqual(["consumption", "consumption"]);
    // The sum of movements is the stock: 1.000 received, 0.650 consumed.
    expect(await rows(sql`select sum(case when to_location_id is not null then quantity else 0 end) - sum(case when from_location_id is not null then quantity else 0 end) as net from inventory.stock_movement where item_id = ${item.id} and (kind <> 'issue' and kind <> 'return')`)).toEqual([{ net: "0.350" }]);
  });

  it("never lets a store go negative, and the refusal leaves nothing behind", async () => {
    const { item, store } = await stocked("2", 100n);
    const before = (await inv().stock.movements({ itemId: item.id })).length;
    expect((await err(inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "crew", id: CREW1 }, quantity: "2.001" }))).message).toMatch(/Not enough stock/);
    expect((await err(inv().stock.transfer({ id: randomUUID(), itemId: item.id, fromStoreId: store.id, toStoreId: (await newStore()).id, quantity: "3" }))).code).toBe("PRECONDITION_FAILED");
    expect((await err(inv().stock.adjust({ id: randomUUID(), itemId: item.id, storeId: store.id, direction: "remove", quantity: "5", reason: "stock take" }))).code).toBe("PRECONDITION_FAILED");
    expect((await inv().stock.movements({ itemId: item.id })).length).toBe(before);
  });

  it("holds two parallel issues to what the store has", async () => {
    const { item, store } = await stocked("5", 100n);
    const go = (crew: string) => err(inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "crew", id: crew }, quantity: "3" }));
    const results = await Promise.all([go(CREW1), go(CREW2)]);
    expect(results.map((r) => r.code).sort()).toEqual(["OK", "PRECONDITION_FAILED"]);
    expect(await onHand(item.id, store.id)).toBe("2.000");
  });

  it("is idempotent by the client's id, and refuses the id for a different request", async () => {
    const { item, store } = await stocked("4", 500n);
    const id = randomUUID();
    const issue = { id, itemId: item.id, storeId: store.id, holder: { kind: "crew" as const, id: CREW1 }, quantity: "1.5" };
    const first = await inv().stock.issue(issue);
    const again = await inv().stock.issue(issue);
    expect(first.replayed).toBe(false);
    expect(again).toMatchObject({ id, replayed: true });
    expect(await onHand(item.id, store.id)).toBe("2.500"); // once
    expect((await err(inv().stock.issue({ ...issue, quantity: "2" }))).code).toBe("CONFLICT");
    expect((await err(callerFor(t, supervisor).inventory.stock.issue(issue))).code).toBe("CONFLICT"); // someone else's id
    // The same id sent at the same time is one movement.
    const parallel = { ...issue, id: randomUUID(), quantity: "0.5" };
    const both = await Promise.all([inv().stock.issue(parallel), inv().stock.issue(parallel)]);
    expect(both.map((b) => b.replayed).sort()).toEqual([false, true]);
    expect(await onHand(item.id, store.id)).toBe("2.000");
  });

  it("requires a reason for adjustments and write-offs and refuses quantities that are not decimals", async () => {
    const { item, store } = await stocked("3", 100n);
    expect((await err(inv().stock.adjust({ id: randomUUID(), itemId: item.id, storeId: store.id, direction: "remove", quantity: "1", reason: "" }))).code).toBe("BAD_REQUEST");
    for (const bad of ["1.0005", "0", "-1", "1e2", "abc"]) {
      expect((await err(inv().stock.receive({ id: randomUUID(), itemId: item.id, storeId: store.id, quantity: bad, unitCost: 1n }))).code).toBe("BAD_REQUEST");
    }
    await inv().stock.adjust({ id: randomUUID(), itemId: item.id, storeId: store.id, direction: "remove", quantity: "0.5", reason: "spillage found at stock take" });
    await inv().stock.writeOff({ id: randomUUID(), itemId: item.id, from: { storeId: store.id }, quantity: "0.5", reason: "expired" });
    expect(await onHand(item.id, store.id)).toBe("2.000");
  });

  it("corrects a mistake with a reversal, once, and not past what stock allows", async () => {
    const { item, store } = await stocked("2", 100n);
    const issue = await inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "crew", id: CREW1 }, quantity: "2" });
    // The crew uses one: reversing the issue would need 2 back from custody.
    const used = await inv().stock.consume({ id: randomUUID(), itemId: item.id, from: { holder: { kind: "crew", id: CREW1 } }, quantity: "1" });
    expect((await err(inv().stock.reverse({ id: randomUUID(), movementId: issue.id, reason: "wrong crew" }))).code).toBe("PRECONDITION_FAILED");
    const undo = await inv().stock.reverse({ id: randomUUID(), movementId: used.id, reason: "keyed in twice" });
    expect(undo.kind).toBe("reversal");
    expect(await custodyOf(item.id, { kind: "crew", id: CREW1 })).toBe("2.000");
    expect((await err(inv().stock.reverse({ id: randomUUID(), movementId: used.id, reason: "again" }))).code).toBe("CONFLICT");
    await inv().stock.reverse({ id: randomUUID(), movementId: issue.id, reason: "wrong crew" });
    expect(await onHand(item.id, store.id)).toBe("2.000");
    expect((await err(inv().stock.reverse({ id: randomUUID(), movementId: undo.id, reason: "undo the undo" }))).code).toBe("BAD_REQUEST");
  });

  it("treats tools and serial items by their own rules", async () => {
    const { item: tool, store } = await stocked("1", 5_000n, { kind: "tool", unit: "each" });
    await inv().stock.issue({ id: randomUUID(), itemId: tool.id, storeId: store.id, holder: { kind: "crew", id: CREW1 }, quantity: "1" });
    expect((await err(inv().stock.consume({ id: randomUUID(), itemId: tool.id, from: { holder: { kind: "crew", id: CREW1 } }, quantity: "1" }))).code).toBe("BAD_REQUEST");
    const meter = await newItem({ kind: "fitting", unit: "each", tracking: "serial", meterModel: true });
    expect((await err(inv().stock.receive({ id: randomUUID(), itemId: meter.id, storeId: store.id, quantity: "1", unitCost: 1n }))).message).toMatch(/serial/);
  });

  it("refuses a person who is not a member as a holder", async () => {
    const { item, store } = await stocked("1", 100n);
    expect((await err(inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "user", id: randomUUID() }, quantity: "1" }))).code).toBe("BAD_REQUEST");
    await inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "user", id: supervisor.userId }, quantity: "1" });
  });

  it("publishes stock_moved with the job and the value, and audits each movement", async () => {
    const { item, store } = await stocked("2", 250n, { chargeItemCode: "FITTING" });
    const wo = randomUUID();
    await inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "crew", id: CREW1 }, quantity: "2" });
    const used = await inv().stock.consume({ id: randomUUID(), itemId: item.id, from: { holder: { kind: "crew", id: CREW1 } }, quantity: "1.5", workOrderId: wo });
    expect(used.lineValue).toBe(375n);
    const events = await rows(sql`select payload from kernel.outbox_event where organization_id = ${A} and type = 'inventory.stock_moved' and payload->>'movementId' = ${used.id}`);
    expect(events[0]!.payload).toMatchObject({ kind: "consumption", workOrderId: wo, lineValue: "375", quantity: "1.500", chargeItemCode: "FITTING", fromHolder: { kind: "crew", id: CREW1 } });
    expect(await rows(sql`select count(*)::int as n from kernel.audit_log where organization_id = ${A} and action = 'inventory.consumption' and subject_id = ${used.id}`)).toEqual([{ n: 1 }]);
    await drainOutbox(t.app, consumers); // nobody consumes it yet; it must not fail
  });
});

describe("valuation (I-01)", () => {
  it("values by weighted average, rounding once per line, from the movements", async () => {
    const item = await newItem({ unit: "m" });
    const store = await newStore();
    const receive = (qty: string, cost: bigint) => inv().stock.receive({ id: randomUUID(), itemId: item.id, storeId: store.id, quantity: qty, unitCost: cost });
    await receive("10", 1_000n); // 10,000
    await receive("10", 2_000n); // 20,000: 20 m for 30,000
    const issued = await inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "crew", id: CREW1 }, quantity: "7" });
    expect(issued.lineValue).toBe(10_500n);
    const used = await inv().stock.consume({ id: randomUUID(), itemId: item.id, from: { holder: { kind: "crew", id: CREW1 } }, quantity: "3.333" });
    expect(used.lineValue).toBe(5_000n); // 3.333 x 10,500 / 7 = 4,999.5, rounded half up once
    const report = await inv().valuation.report({ itemId: item.id, locations: true });
    const row = report.rows[0]!;
    expect(report.method).toBe("weighted_average");
    expect(report.currency).toBeTruthy();
    // 30,000 received, minus what was consumed: held value is the sum of the lines on each location.
    expect(row.value).toBe(30_000n - used.lineValue);
    expect(row.quantity).toBe("16.667");
    expect(row.inStores).toBe("13.000");
    expect(row.inCustody).toBe("3.667");
    expect(row.locations.reduce((a, l) => a + l.value, 0n)).toBe(row.value);
    expect(report.totalValue).toBeGreaterThanOrEqual(row.value);
  });

  it("values nothing for an item with no stock and survives a reversal exactly", async () => {
    const { item, store } = await stocked("3", 333n);
    const [m] = await inv().stock.movements({ itemId: item.id });
    await inv().stock.reverse({ id: randomUUID(), movementId: m!.id, reason: "received twice by mistake" });
    const report = await inv().valuation.report({ itemId: item.id });
    expect(report.rows).toEqual([]);
    expect(await onHand(item.id, store.id)).toBe("0.000");
  });
});

describe("serials (I-01)", () => {
  it("registers meters with a unique serial per organization and keeps a custody trail", async () => {
    const meter = await newItem({ kind: "fitting", unit: "each", tracking: "serial", meterModel: true });
    const store = await newStore();
    const serial = `sn-${randomUUID().slice(0, 8)}`;
    const reg = await inv().serials.register({ itemId: meter.id, storeId: store.id, units: [{ id: randomUUID(), serial: ` ${serial} `, unitCost: 4_500n }] });
    const SERIAL = serial.toUpperCase();
    expect(reg[0]).toMatchObject({ serial: SERIAL, replayed: false });
    expect((await err(inv().serials.register({ itemId: meter.id, storeId: store.id, units: [{ id: randomUUID(), serial, unitCost: null }] }))).code).toBe("CONFLICT");
    // The same event id again is a replay.
    const eventId = randomUUID();
    const more = { itemId: meter.id, storeId: store.id, units: [{ id: eventId, serial: `${serial}-2`, unitCost: null }] };
    expect((await inv().serials.register(more))[0]!.replayed).toBe(false);
    expect((await inv().serials.register(more))[0]!.replayed).toBe(true);

    const store2 = await newStore();
    await inv().serials.transfer({ id: randomUUID(), serial, storeId: store2.id });
    await inv().serials.issue({ id: randomUUID(), serial, holder: { kind: "crew", id: CREW1 } });
    expect((await inv().serials.get({ serial })).status).toBe("issued");
    // Installing and removing come with I-02: here the machine refuses moves out of order.
    expect((await err(inv().serials.issue({ id: randomUUID(), serial, holder: { kind: "crew", id: CREW2 } }))).code).toBe("PRECONDITION_FAILED");
    expect((await err(inv().serials.retire({ id: randomUUID(), serial, reason: "x" }))).code).toBe("BAD_REQUEST"); // reason too short
    await inv().serials.returnToStore({ id: randomUUID(), serial, storeId: store.id });
    await inv().serials.retire({ id: randomUUID(), serial, reason: "failed bench test" });
    const got = await inv().serials.get({ serial });
    expect(got.status).toBe("retired");
    expect(got.trail.map((e) => e.kind)).toEqual(["register", "transfer", "issue", "return", "retire"]);
    expect((await err(inv().serials.transfer({ id: randomUUID(), serial, storeId: store2.id }))).code).toBe("PRECONDITION_FAILED");

    const listed = await inv().serials.list({ itemId: meter.id, status: "in_store", limit: 50, offset: 0 });
    expect(listed.map((u) => u.serial)).toEqual([`${SERIAL}-2`]);
    // Quantity on hand of a serial item is the count of units in stores; value is their costs.
    expect((await inv().stock.onHand({ itemId: meter.id }))[0]).toMatchObject({ quantity: "1.000", value: 0n });
  });

  it("counts held units in the valuation and drops installed or retired ones", async () => {
    const meter = await newItem({ kind: "fitting", unit: "each", tracking: "serial" });
    const store = await newStore();
    await inv().serials.register({ itemId: meter.id, storeId: store.id, units: [{ id: randomUUID(), serial: code("V1"), unitCost: 4_000n }, { id: randomUUID(), serial: code("V2"), unitCost: 6_000n }] });
    expect((await inv().valuation.report({ itemId: meter.id })).rows[0]).toMatchObject({ quantity: "2.000", value: 10_000n, averageCost: 5_000n });
  });
});

describe("reorder levels (I-01, NF-24)", () => {
  const open = (itemCode: string) => rows(sql`select id, owner_user_id, status, raised_at, occurrences from kernel.exception where organization_id = ${A} and type = 'LOW_STOCK' and subject_ref = ${itemCode} and status <> 'resolved'`);

  it("raises one visible exception with an owner when stock falls to the level, and resolves it itself", async () => {
    const item = await newItem({ reorderLevel: "2", ownerUserId: supervisor.userId, unit: "bag" });
    const store = await newStore();
    expect(await open(item.code)).toHaveLength(1); // no stock yet: at the level of 2 or below
    await inv().stock.receive({ id: randomUUID(), itemId: item.id, storeId: store.id, quantity: "10", unitCost: 100n });
    expect(await open(item.code)).toHaveLength(0);
    await inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "crew", id: CREW1 }, quantity: "8" });
    const raised = await open(item.code);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ owner_user_id: supervisor.userId, status: "open" });
    expect(raised[0]!.raised_at).toBeTruthy(); // age is measured from here
    // More movements do not raise a second one, and stock held by a crew does not count.
    await inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "crew", id: CREW2 }, quantity: "0.5" });
    expect(await open(item.code)).toHaveLength(1);
    expect(await rows(sql`select count(*)::int as n from kernel.outbox_event where organization_id = ${A} and type = 'inventory.low_stock' and payload->>'itemId' = ${item.id}`)).toEqual([{ n: 2 }]); // at creation and at the fall
    await inv().stock.returnFromHolder({ id: randomUUID(), itemId: item.id, holder: { kind: "crew", id: CREW1 }, storeId: store.id, quantity: "8" });
    expect(await open(item.code)).toHaveLength(0);
  });

  it("is caught by the worker sweep after a level change made behind its back, and by removing the level", async () => {
    const { item } = await stocked("5", 100n, { reorderLevel: "1" });
    expect(await open(item.code)).toHaveLength(0);
    await t.admin.execute(sql`update inventory.item set reorder_level = 6 where id = ${item.id}`);
    expect(await sweepLowStock(t.app)).toBeGreaterThanOrEqual(1);
    expect(await open(item.code)).toHaveLength(1);
    expect(await sweepLowStock(t.app)).toBe(0); // idempotent
    await t.admin.execute(sql`update inventory.item set reorder_level = null where id = ${item.id}`);
    await sweepLowStock(t.app);
    expect(await open(item.code)).toHaveLength(0);
  });

  it("lets a manager run the check, and raises it when the level is set through the API", async () => {
    const { item } = await stocked("3", 100n);
    await inv().items.update({ id: item.id, reorderLevel: "3" });
    expect(await open(item.code)).toHaveLength(1);
    expect(await inv().lowStock.check()).toMatchObject({ raised: 0 });
    await inv().items.update({ id: item.id, active: false });
    expect(await open(item.code)).toHaveLength(0);
  });

  it("does not sweep an organization without the licence", async () => {
    const { item } = await stocked("1", 100n, { reorderLevel: "5" });
    await t.admin.execute(sql`update kernel.exception set status = 'resolved' where organization_id = ${A} and subject_ref = ${item.code}`);
    await setEntitlements(t.app, A, ["accounts"]);
    await sweepLowStock(t.app);
    expect(await open(item.code)).toHaveLength(0);
  });
});

describe("licensing and permissions (K-04)", () => {
  it("answers NOT_FOUND while Inventory is unlicensed, and works with Work Orders and Billing off", async () => {
    await setEntitlements(t.app, A, ["accounts"]);
    expect((await err(inv().items.list())).code).toBe("NOT_FOUND");
    expect((await err(inv().stock.onHand())).code).toBe("NOT_FOUND");
    await setEntitlements(t.app, A, ["inventory"]);
    expect((await err(inv().items.list())).code).toBe("OK");
  });

  it("lets a supervisor issue and read but not receive; a clerk nothing", async () => {
    const { item, store } = await stocked("2", 100n);
    const sup = callerFor(t, supervisor).inventory;
    await sup.stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "crew", id: CREW1 }, quantity: "1" });
    expect((await err(sup.stock.receive({ id: randomUUID(), itemId: item.id, storeId: store.id, quantity: "1", unitCost: 1n }))).code).toBe("FORBIDDEN");
    expect((await err(sup.items.create({ code: code("X"), name: "x", kind: "fitting", unit: "each" }))).code).toBe("FORBIDDEN");
    expect((await err(sup.items.list())).code).toBe("OK");
    const clk = callerFor(t, clerk).inventory;
    expect((await err(clk.items.list())).code).toBe("FORBIDDEN");
  });

  it("keeps tenant B out of A's stock", async () => {
    const { item, store } = await stocked("2", 100n);
    const b = callerFor(t, ownerB).inventory;
    expect((await err(b.stock.issue({ id: randomUUID(), itemId: item.id, storeId: store.id, holder: { kind: "crew", id: CREW1 }, quantity: "1" }))).code).toBe("NOT_FOUND");
    expect((await err(b.items.get({ id: item.id }))).code).toBe("NOT_FOUND");
    expect(await b.items.list()).toEqual([]);
  });
});
