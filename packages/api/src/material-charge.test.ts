import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_STATUS_RULES } from "@flowless/shared-types";
import { setEntitlements } from "./kernel/entitlement-store";
import { drainOutbox, replayEvents } from "./kernel/events";
import { consumers } from "./wiring";
import { setupMeteringEnv, type MeteringEnv } from "./modules/metering/test/test-support";
import { materialChargingSetting } from "./modules/inventory";

/*
 * I-05: material consumed on a job is charged to the customer account, by configuration. Cross-module (Inventory, Work
 * Orders, Accounts, Tariffs, Billing), so it lives beside meter-flow.test.ts.
 */

let env: MeteringEnv;
let invoiceType: string;
let storeId: string;
beforeAll(async () => {
  env = await setupMeteringEnv();
  await setEntitlements(env.t.app, env.orgA, [...FULL]);
  invoiceType = `mat_${randomUUID().slice(0, 6)}`;
  await env.admin.tariffs.invoiceTypes.create({ code: invoiceType, name: "Materials test", appliesTo: "account" });
  storeId = (await inv().stores.create({ code: uniq("ST"), name: "Main store" })).id;
});
afterAll(() => env?.t.stop());

const FULL = ["accounts", "tariffs", "billing", "work-orders", "inventory"] as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const rows = (q: ReturnType<typeof sql>) => env.t.admin.execute<Row>(q);
const drain = () => drainOutbox(env.t.app, consumers);
const inv = () => env.admin.inventory;
let n = 0;
const uniq = (p: string) => `${p}-${++n}-${randomUUID().slice(0, 5)}`;

async function configure(over: Record<string, unknown> = {}) {
  const current = (await env.admin.config.list()).find((s) => s.key === materialChargingSetting.key)!;
  await env.admin.config.set({ key: materialChargingSetting.key, value: { enabled: true, invoiceTypeCode: invoiceType, ownerUserId: null, ...over }, expectedVersion: current.version });
}

beforeEach(async () => {
  await setEntitlements(env.t.app, env.orgA, [...FULL]);
  await configure();
});

/** A material charge item priced 250.00 a unit. */
async function chargeItem(amount = 25_000n) {
  const code = uniq("mat").replace(/-/g, "_").toLowerCase();
  await env.admin.tariffs.chargeItems.create({ code, name: "Pipe charge", type: "material", amount });
  return code;
}

async function stocked(over: Record<string, unknown> = {}, qty = "20", cost = 10_000n) {
  const item = await inv().items.create({ code: uniq("IT"), name: "Pipe 25mm", kind: "fitting", unit: "m", ...over } as never);
  await inv().stock.receive({ id: randomUUID(), itemId: item.id, storeId, quantity: qty, unitCost: cost });
  return item;
}

async function job() {
  const customer = await env.admin.accounts.customers.create({ type: "person", name: `Customer ${randomUUID().slice(0, 6)}` });
  const account = await env.admin.accounts.create({ customerId: customer.id });
  const sp = await env.admin.accounts.servicePoints.create({ accountId: account.id, address: "Plot 9", routeId: env.routes.route.id });
  const wo = await env.admin.workOrders.create({ kind: "meter_installation", title: uniq("J"), assetId: sp.id, assigneeId: env.members.technician.userId });
  return { accountId: account.id, workOrderId: wo.id };
}

const consume = async (itemId: string, workOrderId: string | undefined, quantity = "2") => {
  const id = randomUUID();
  await inv().stock.consume({ id, itemId, from: { storeId }, quantity, ...(workOrderId ? { workOrderId } : {}) });
  await drain();
  return id;
};
const chargeOf = async (movementId: string) => (await inv().charges.list({})).find((c) => c.movementId === movementId);
const balance = async (accountId: string) => (await env.admin.billing.balance({ accountId })).balance;
const open = () => rows(sql`select dedupe_key, owner_user_id from kernel.exception where organization_id = ${env.orgA} and type = 'MATERIAL_CHARGE_FAILED' and status <> 'resolved'`);

describe("charging materials consumed on a job (I-05)", () => {
  it("charges a billable item by sale price, citing the charge item, once", async () => {
    const code = await chargeItem();
    const item = await stocked({ billable: true, chargeItemCode: code, pricingBasis: "sale_price", salePrice: 30_050n });
    const j = await job();
    const move = await consume(item.id, j.workOrderId, "2.5");
    const charge = await chargeOf(move);
    // 2.5 x 300.50 = 751.25 -> 75,125 minor units
    expect(charge).toMatchObject({ status: "charged", accountId: j.accountId, amount: 75_125n, pricingBasis: "sale_price", reasonCode: null });
    expect(await balance(j.accountId)).toBe(75_125n);
    const doc = await env.admin.billing.documents.get({ id: charge!.documentId! });
    expect(doc.lines[0]).toMatchObject({ chargeType: "material", amount: 75_125n });
    // Delivering again (a drained queue, a redelivery) changes nothing.
    await drain();
    expect(await balance(j.accountId)).toBe(75_125n);
  });

  it("prices by cost plus markup and by the charge item's amount in force", async () => {
    const code = await chargeItem(25_000n);
    const plus = await stocked({ billable: true, chargeItemCode: code, pricingBasis: "cost_plus", markupBp: 2_500 }, "20", 10_000n);
    const tariff = await stocked({ billable: true, chargeItemCode: code, pricingBasis: "charge_item_price" });
    const j = await job();
    const a = await chargeOf(await consume(plus.id, j.workOrderId, "3")); // cost 3 x 100.00 = 300.00, +25% = 375.00
    expect(a).toMatchObject({ status: "charged", amount: 37_500n });
    const b = await chargeOf(await consume(tariff.id, j.workOrderId, "2")); // 2 x 250.00
    expect(b).toMatchObject({ status: "charged", amount: 50_000n });
    const doc = await env.admin.billing.documents.get({ id: b!.documentId! });
    expect(doc.lines[0]!.chargeItemAmountId).toBeTruthy();
    expect(await balance(j.accountId)).toBe(87_500n);
  });

  it("does not charge a non-billable item, a consumption without a job, or anything while the switch is off, and says why", async () => {
    const code = await chargeItem();
    const plain = await stocked();
    const billable = await stocked({ billable: true, chargeItemCode: code, pricingBasis: "sale_price", salePrice: 1_000n });
    const j = await job();
    expect(await chargeOf(await consume(plain.id, j.workOrderId))).toMatchObject({ status: "skipped", reasonCode: "not_billable" });
    expect(await chargeOf(await consume(billable.id, undefined))).toMatchObject({ status: "skipped", reasonCode: "no_work_order" });
    await configure({ enabled: false });
    expect(await chargeOf(await consume(billable.id, j.workOrderId))).toMatchObject({ status: "skipped", reasonCode: "charging_off" });
    expect(await balance(j.accountId)).toBe(0n);
    expect((await inv().charges.list({ status: "skipped", workOrderId: j.workOrderId })).length).toBe(2);
  });

  it("skips a job that is not about a customer account", async () => {
    const code = await chargeItem();
    const item = await stocked({ billable: true, chargeItemCode: code, pricingBasis: "sale_price", salePrice: 1_000n });
    const orphan = await env.admin.workOrders.create({ kind: "repair", title: uniq("R"), assigneeId: env.members.technician.userId });
    expect(await chargeOf(await consume(item.id, orphan.id))).toMatchObject({ status: "skipped", reasonCode: "no_account" });
  });

  it("skips quietly when the account's status takes no material charges (C-04)", async () => {
    const code = await chargeItem();
    const item = await stocked({ billable: true, chargeItemCode: code, pricingBasis: "sale_price", salePrice: 1_000n });
    const j = await job();
    const current = (await env.admin.config.list()).find((s) => s.key === "accounts.status_rules")!;
    const none = { billsConsumption: false, chargeTypes: ["fee"] };
    await env.admin.config.set({ key: "accounts.status_rules", value: { ...DEFAULT_STATUS_RULES, NEW: { CONNECTED: none, DISCONNECTED: none } }, expectedVersion: current.version });
    expect(await chargeOf(await consume(item.id, j.workOrderId))).toMatchObject({ status: "skipped", reasonCode: "account_status" });
    expect(await balance(j.accountId)).toBe(0n);
    await env.admin.config.set({ key: "accounts.status_rules", value: DEFAULT_STATUS_RULES, expectedVersion: current.version + 1 });
  });

  it("voids the charge when the consumption is reversed, and a reversal before the charge means it is never charged", async () => {
    const code = await chargeItem();
    const item = await stocked({ billable: true, chargeItemCode: code, pricingBasis: "sale_price", salePrice: 10_000n });
    const j = await job();
    const move = await consume(item.id, j.workOrderId, "4");
    expect(await balance(j.accountId)).toBe(40_000n);
    await inv().stock.reverse({ id: randomUUID(), movementId: move, reason: "Recorded on the wrong job" });
    await drain();
    expect(await chargeOf(move)).toMatchObject({ status: "reversed", reasonCode: "returned" });
    expect(await balance(j.accountId)).toBe(0n);
    const docs = await env.admin.billing.documents.list({ accountId: j.accountId });
    expect(docs.map((d) => d.kind).sort()).toEqual(["invoice", "reversal"]);
    await drain();
    expect(await balance(j.accountId)).toBe(0n);

    // Reversed while the event for the consumption is still queued: charging never happens.
    const id = randomUUID();
    await inv().stock.consume({ id, itemId: item.id, from: { storeId }, quantity: "1", workOrderId: j.workOrderId });
    await inv().stock.reverse({ id: randomUUID(), movementId: id, reason: "Oops" });
    await drain();
    expect(await chargeOf(id)).toMatchObject({ status: "reversed" });
    expect(await balance(j.accountId)).toBe(0n);
  });

  it("does not charge a return of unused stock", async () => {
    const code = await chargeItem();
    const item = await stocked({ billable: true, chargeItemCode: code, pricingBasis: "sale_price", salePrice: 10_000n });
    const j = await job();
    const holder = { kind: "user" as const, id: env.members.supervisor.userId };
    await inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId, holder, quantity: "3", workOrderId: j.workOrderId });
    await inv().stock.returnFromHolder({ id: randomUUID(), itemId: item.id, storeId, holder, quantity: "3", workOrderId: j.workOrderId });
    await drain();
    expect(await inv().charges.list({ workOrderId: j.workOrderId })).toEqual([]);
    expect(await balance(j.accountId)).toBe(0n);
  });

  it("never charges on a replay, records it, and retry charges once", async () => {
    const code = await chargeItem();
    const item = await stocked({ billable: true, chargeItemCode: code, pricingBasis: "sale_price", salePrice: 10_000n });
    const j = await job();
    const move = await consume(item.id, j.workOrderId);
    const consumer = consumers.find((c) => c.name === "inventory.charge_materials_consumed")!;
    // Replaying with the decision on file changes nothing.
    await replayEvents(env.t.app, consumer as never, { organizationId: env.orgA });
    expect(await balance(j.accountId)).toBe(20_000n);
    // Replaying with no decision on file (an import wrote the event) bills nothing.
    await rows(sql`delete from inventory.material_charge where movement_id = ${move}`);
    await replayEvents(env.t.app, consumer as never, { organizationId: env.orgA });
    expect(await chargeOf(move)).toMatchObject({ status: "skipped", reasonCode: "replay" });
    // The office charges it on purpose; the document key is the movement, so the invoice already posted is returned, not duplicated.
    const retried = await inv().charges.retry({ movementId: move });
    expect(retried.status).toBe("charged");
    expect(await balance(j.accountId)).toBe(20_000n);
    expect((await env.admin.billing.documents.list({ accountId: j.accountId })).length).toBe(1);
  });

  it("raises an exception with an owner when the charge fails, and clears it once retry succeeds", async () => {
    const code = uniq("nofee").replace(/-/g, "_").toLowerCase();
    await env.admin.tariffs.chargeItems.create({ code, name: "No price yet", type: "material" });
    const item = await stocked({ billable: true, chargeItemCode: code, pricingBasis: "charge_item_price", ownerUserId: env.members.supervisor.userId });
    const j = await job();
    const move = await consume(item.id, j.workOrderId);
    expect(await chargeOf(move)).toMatchObject({ status: "failed", reasonCode: "charge_failed" });
    const raised = (await open()).filter((e) => e.dedupe_key === `material_charge:${move}`);
    expect(raised).toHaveLength(1);
    expect(raised[0]!.owner_user_id).toBe(env.members.supervisor.userId);
    // The office fixes the price and retries.
    const found = (await env.admin.tariffs.chargeItems.list({})).find((c) => c.code === code)!;
    await env.admin.tariffs.chargeItems.addAmountVersion({ chargeItemId: found.id, amount: 5_000n, effectiveFrom: new Date().toISOString().slice(0, 10) });
    const retried = await inv().charges.retry({ movementId: move });
    expect(retried.status).toBe("charged");
    expect((await open()).filter((e) => e.dedupe_key === `material_charge:${move}`)).toEqual([]);
    expect(await balance(j.accountId)).toBe(10_000n);
  });

  it("leaves Billing alone when Billing is unlicensed, and Work Orders off skips with a reason", async () => {
    const code = await chargeItem();
    const item = await stocked({ billable: true, chargeItemCode: code, pricingBasis: "sale_price", salePrice: 10_000n });
    const j = await job();
    await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "work-orders", "inventory"]);
    expect(await chargeOf(await consume(item.id, j.workOrderId))).toMatchObject({ status: "skipped", reasonCode: "billing_off" });
    await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "billing", "inventory"]);
    expect(await chargeOf(await consume(item.id, j.workOrderId))).toMatchObject({ status: "skipped", reasonCode: "work_orders_off" });
    await setEntitlements(env.t.app, env.orgA, [...FULL]);
    expect(await balance(j.accountId)).toBe(0n);
    expect(await open()).toEqual([]);
  });

  it("charges nothing, and breaks nothing, when Inventory is unlicensed", async () => {
    await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "billing", "work-orders"]);
    const j = await job();
    const dist = await drain();
    expect(dist.failed).toBe(0);
    expect(await balance(j.accountId)).toBe(0n);
  });

  it("validates the billing shape of an item", async () => {
    await expect(inv().items.create({ code: uniq("B"), name: "x", kind: "fitting", unit: "each", billable: true })).rejects.toThrow(/charge item code/);
    await expect(inv().items.create({ code: uniq("B"), name: "x", kind: "fitting", unit: "each", billable: true, chargeItemCode: "materials", pricingBasis: "sale_price" })).rejects.toThrow(/sale price/);
    await expect(inv().items.create({ code: uniq("B"), name: "x", kind: "fitting", unit: "each", billable: true, chargeItemCode: "materials", pricingBasis: "cost_plus" })).rejects.toThrow(/markup/);
    const ok = await inv().items.create({ code: uniq("B"), name: "x", kind: "fitting", unit: "each", billable: true, chargeItemCode: "materials", pricingBasis: "cost_plus", markupBp: 1_000 });
    expect(ok).toMatchObject({ billable: true, pricingBasis: "cost_plus", markupBp: 1_000 });
    const off = await inv().items.update({ id: ok.id, billable: false });
    expect(off.billable).toBe(false);
  });
});
