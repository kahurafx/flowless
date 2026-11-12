import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transaction } from "./client";
import { item, location, materialCharge, serialEvent, serialUnit, stockMovement } from "./schema";
import { withTenant } from "./tenant";
import { startTestDatabase, tenants, type TestDatabase } from "./testing";

/** Drizzle wraps driver errors; the Postgres error is the `cause`. */
const pgError = (pattern: RegExp) => ({ cause: { message: expect.stringMatching(pattern) } });

let t: TestDatabase;
beforeAll(async () => {
  t = await startTestDatabase();
});
afterAll(() => t?.stop());

const asA = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app, tenants.a.id, fn);
const asB = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app, tenants.b.id, fn);

let n = 0;
async function newItem(org: string = tenants.a.id, over: Partial<typeof item.$inferInsert> = {}) {
  n += 1;
  return withTenant(t.app, org, async (tx) => (await tx.insert(item).values({ organizationId: org, code: `IT-${n}-${randomUUID().slice(0, 4)}`, name: "Pipe", kind: "fitting", unit: "each", ...over }).returning())[0]!);
}
async function newStore(org: string = tenants.a.id) {
  n += 1;
  return withTenant(t.app, org, async (tx) => (await tx.insert(location).values({ organizationId: org, kind: "store", code: `ST-${n}-${randomUUID().slice(0, 4)}`, name: "Main store" }).returning())[0]!);
}

const receipt = (org: string, itemId: string, to: string, over: Partial<typeof stockMovement.$inferInsert> = {}) => ({
  organizationId: org,
  kind: "receipt" as const,
  itemId,
  quantity: "10.500",
  unitCost: 1200n,
  lineValue: 12600n,
  toLocationId: to,
  source: "api",
  fingerprint: "f",
  ...over,
});

describe("inventory (I-01)", () => {
  it("isolates every table by organization", async () => {
    const i = await newItem();
    const s = await newStore();
    await asA((tx) => tx.insert(stockMovement).values(receipt(tenants.a.id, i.id, s.id)));
    expect(await asB((tx) => tx.select().from(item))).toEqual([]);
    expect(await asB((tx) => tx.select().from(location))).toEqual([]);
    expect(await asB((tx) => tx.select().from(stockMovement))).toEqual([]);
    // B cannot write A's organization id, nor reference A's item.
    await expect(asB((tx) => tx.insert(item).values({ organizationId: tenants.a.id, code: "X", name: "x", kind: "fitting", unit: "each" }))).rejects.toThrow();
    const sb = await newStore(tenants.b.id);
    await expect(asB((tx) => tx.insert(stockMovement).values(receipt(tenants.b.id, i.id, sb.id)))).rejects.toMatchObject(pgError(/stock_movement_item_fk|foreign key/));
  });

  it("keeps the movement log append-only for the app role", async () => {
    const i = await newItem();
    const s = await newStore();
    const [m] = await asA((tx) => tx.insert(stockMovement).values(receipt(tenants.a.id, i.id, s.id)).returning());
    await expect(asA((tx) => tx.execute(sql`update inventory.stock_movement set quantity = 99 where id = ${m!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from inventory.stock_movement where id = ${m!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`truncate inventory.stock_movement`))).rejects.toMatchObject(pgError(/permission denied/));
  });

  it("refuses a movement of the wrong shape or a zero quantity", async () => {
    const i = await newItem();
    const s = await newStore();
    const s2 = await newStore();
    await expect(asA((tx) => tx.insert(stockMovement).values(receipt(tenants.a.id, i.id, s.id, { quantity: "0" })))).rejects.toMatchObject(pgError(/quantity_positive/));
    await expect(asA((tx) => tx.insert(stockMovement).values(receipt(tenants.a.id, i.id, s.id, { unitCost: null })))).rejects.toMatchObject(pgError(/stock_movement_shape/));
    await expect(asA((tx) => tx.insert(stockMovement).values(receipt(tenants.a.id, i.id, s.id, { kind: "adjustment", unitCost: null })))).rejects.toMatchObject(pgError(/stock_movement_shape/)); // no reason
    await expect(asA((tx) => tx.insert(stockMovement).values(receipt(tenants.a.id, i.id, s.id, { kind: "transfer", fromLocationId: s.id })))).rejects.toMatchObject(pgError(/places_differ/));
    await expect(asA((tx) => tx.insert(stockMovement).values(receipt(tenants.a.id, i.id, s.id, { kind: "consumption" })))).rejects.toMatchObject(pgError(/stock_movement_shape/));
    await expect(asA((tx) => tx.insert(stockMovement).values(receipt(tenants.a.id, i.id, s.id, { kind: "reversal", fromLocationId: s2.id })))).rejects.toMatchObject(pgError(/reversal_link|shape/));
  });

  it("lets a movement be reversed once", async () => {
    const i = await newItem();
    const s = await newStore();
    const [m] = await asA((tx) => tx.insert(stockMovement).values(receipt(tenants.a.id, i.id, s.id)).returning());
    const reversal = { ...receipt(tenants.a.id, i.id, s.id), kind: "reversal" as const, unitCost: null, toLocationId: null, fromLocationId: s.id, reversesMovementId: m!.id, reason: "wrong item" };
    await asA((tx) => tx.insert(stockMovement).values(reversal));
    await expect(asA((tx) => tx.insert(stockMovement).values(reversal))).rejects.toMatchObject(pgError(/reversed_once|duplicate key/));
  });

  it("keeps quantities decimal and item identity fixed", async () => {
    const i = await newItem(tenants.a.id, { reorderLevel: "2.250" });
    const s = await newStore();
    const [m] = await asA((tx) => tx.insert(stockMovement).values(receipt(tenants.a.id, i.id, s.id, { quantity: "0.125" })).returning());
    expect(m!.quantity).toBe("0.125");
    await asA((tx) => tx.execute(sql`update inventory.item set name = 'Renamed', reorder_level = 3 where id = ${i.id}`));
    await expect(asA((tx) => tx.execute(sql`update inventory.item set unit = 'm' where id = ${i.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`update inventory.item set tracking = 'serial' where id = ${i.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from inventory.item where id = ${i.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.insert(item).values({ organizationId: tenants.a.id, code: `M-${n}`, name: "Meter", kind: "fitting", unit: "each", meterModel: true }))).rejects.toMatchObject(pgError(/meter_is_serial|meter_model/));
  });

  it("holds one serial per organization and an append-only trail", async () => {
    const meter = await newItem(tenants.a.id, { tracking: "serial", meterModel: true });
    const s = await newStore();
    const serial = `SN-${randomUUID().slice(0, 8)}`;
    const [u] = await asA((tx) => tx.insert(serialUnit).values({ organizationId: tenants.a.id, itemId: meter.id, serial }).returning());
    await expect(asA((tx) => tx.insert(serialUnit).values({ organizationId: tenants.a.id, itemId: meter.id, serial }))).rejects.toMatchObject(pgError(/serial_unit_serial_unique|duplicate key/));
    const other = await newItem(tenants.b.id, { tracking: "serial" });
    await asB((tx) => tx.insert(serialUnit).values({ organizationId: tenants.b.id, itemId: other.id, serial }));
    const ev = { organizationId: tenants.a.id, serialUnitId: u!.id, kind: "register" as const, toStatus: "in_store" as const, toLocationId: s.id, source: "api", fingerprint: "f" };
    const [e] = await asA((tx) => tx.insert(serialEvent).values(ev).returning());
    await expect(asA((tx) => tx.execute(sql`update inventory.serial_event set reason = 'x' where id = ${e!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`update inventory.serial_unit set serial = 'Z' where id = ${u!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    // Shape: an install needs a service point; an in-store unit needs a place; a retired one has none.
    await expect(asA((tx) => tx.insert(serialEvent).values({ ...ev, kind: "install", fromStatus: "issued", toStatus: "installed", toLocationId: null }))).rejects.toMatchObject(pgError(/serial_event_shape/));
    await expect(asA((tx) => tx.insert(serialEvent).values({ ...ev, kind: "transfer", fromStatus: "in_store", toLocationId: null }))).rejects.toMatchObject(pgError(/serial_event_place/));
    await expect(asA((tx) => tx.insert(serialEvent).values({ ...ev, kind: "retire", fromStatus: "in_store", toStatus: "retired", toLocationId: null }))).rejects.toMatchObject(pgError(/serial_event_shape/)); // no reason
  });

  it("finds organizations for the low-stock sweep", async () => {
    await t.admin.execute(sql`insert into kernel.organization_module (organization_id, module) values (${tenants.a.id}, 'inventory') on conflict do nothing`);
    await newItem(tenants.a.id, { reorderLevel: "1.000" });
    const found = await t.app.execute<{ organization_id: string }>(sql`select * from inventory.low_stock_organizations(null, 50)`);
    expect(found.map((r) => r.organization_id)).toContain(tenants.a.id);
    expect(found.map((r) => r.organization_id)).not.toContain(tenants.b.id);
  });

  it("checks the billing shape of an item and guards the charge decision table (I-05)", async () => {
    const base = { organizationId: tenants.a.id, name: "Pipe", kind: "fitting" as const, unit: "each" };
    const code = () => `BI-${randomUUID().slice(0, 8)}`;
    const insert = (over: Partial<typeof item.$inferInsert>) => asA((tx) => tx.insert(item).values({ ...base, code: code(), ...over }));
    await expect(insert({ billable: true })).rejects.toMatchObject(pgError(/item_billable_shape/));
    await expect(insert({ billable: true, chargeItemCode: "materials" })).rejects.toMatchObject(pgError(/item_billable_shape/));
    await expect(insert({ billable: true, chargeItemCode: "materials", pricingBasis: "sale_price" })).rejects.toMatchObject(pgError(/item_billable_shape/));
    await expect(insert({ billable: true, chargeItemCode: "materials", pricingBasis: "cost_plus" })).rejects.toMatchObject(pgError(/item_billable_shape/));
    await expect(insert({ pricingBasis: "guess" as never })).rejects.toMatchObject(pgError(/item_pricing_basis_valid/));
    await expect(insert({ salePrice: -1n })).rejects.toMatchObject(pgError(/item_price_nonnegative/));
    await insert({ billable: true, chargeItemCode: "materials", pricingBasis: "sale_price", salePrice: 100n });
    const i = await newItem();
    await asA((tx) => tx.execute(sql`update inventory.item set billable = false, sale_price = 5 where id = ${i.id}`));

    const s = await newStore();
    const move = (await asA((tx) => tx.insert(stockMovement).values(receipt(tenants.a.id, i.id, s.id, { kind: "consumption", toLocationId: null, fromLocationId: s.id, unitCost: null })).returning()))[0]!;
    const row = { organizationId: tenants.a.id, movementId: move.id, itemId: i.id, status: "skipped" as const, quantity: "1.000" };
    const [charge] = await asA((tx) => tx.insert(materialCharge).values(row).returning());
    await expect(asA((tx) => tx.insert(materialCharge).values(row))).rejects.toMatchObject(pgError(/material_charge_movement_unique/));
    await expect(asA((tx) => tx.insert(materialCharge).values({ ...row, movementId: randomUUID() }))).rejects.toMatchObject(pgError(/material_charge_movement_fk|foreign key/));
    await expect(asA((tx) => tx.execute(sql`update inventory.material_charge set status = 'charged' where id = ${charge!.id}`))).rejects.toMatchObject(pgError(/material_charge_charged_has_document/));
    await asA((tx) => tx.execute(sql`update inventory.material_charge set status = 'charged', document_id = ${randomUUID()} where id = ${charge!.id}`));
    await expect(asA((tx) => tx.execute(sql`update inventory.material_charge set movement_id = ${randomUUID()} where id = ${charge!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from inventory.material_charge where id = ${charge!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    expect(await asB((tx) => tx.select().from(materialCharge))).toEqual([]);
  });
});
