// Dev data for Inventory (Phase 10), for MAJISAFI. Written through the real API as the owner. Contents:
//  - two stores (the main store and a Kahawa West depot);
//  - items: HDPE pipe 25 mm (a consumable, in metres, BILLABLE to the customer at a sale price), PTFE tape and sealant
//    (consumables), saddle clamps (a fitting), a gate valve left BELOW its reorder level (a LOW_STOCK exception) and the
//    DN15 meter model tracked by serial number (five units, one issued to the technician `juma`);
//  - one consumable (the sealant, in kg) drawn by TWO crews against the same store, each consuming part of its own custody;
//  - the pipe consumed on a job (a meter installation on Mary Akinyi's connection) so the customer is charged: this switches
//    `inventory.materialCharging` on for MAJISAFI and needs the `materials` invoice type (created here if the organization
//    was seeded before it existed) and Billing.
// Movements have fixed ids and an item that already exists is left alone, so a second run changes nothing. Skipped with a log
// line when Inventory is not licensed.
import { createCaller } from "@flowless/api";

type Api = ReturnType<typeof createCaller>;

export interface InventorySeedContext {
  api: Api;
  drain: () => Promise<unknown>;
  /** The technician who holds one meter in custody. */
  technicianId: string | null;
}

export interface InventorySeedOutcome {
  items: number;
  serials: number;
  charged: number;
  skipped: string | null;
}

const ID = (n: number) => `5eed1000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const CREW_A = "5eed1000-0000-4000-8000-0000000000a1";
const CREW_B = "5eed1000-0000-4000-8000-0000000000b2";
const SERIALS = ["SEED-DN15-0001", "SEED-DN15-0002", "SEED-DN15-0003", "SEED-DN15-0004", "SEED-DN15-0005"] as const;

export async function seedInventoryData(cx: InventorySeedContext): Promise<InventorySeedOutcome> {
  const { api } = cx;
  const outcome: InventorySeedOutcome = { items: 0, serials: 0, charged: 0, skipped: null };
  const licensed = await api.entitlements.list();
  if (!licensed.includes("inventory")) return { ...outcome, skipped: "Inventory is not licensed" };

  /* ---------- stores ---------- */
  const stores = new Map((await api.inventory.stores.list()).map((s) => [s.code, s.id]));
  for (const [code, name] of [["MAIN", "Main store"], ["KW-DEPOT", "Kahawa West depot"]] as const) {
    if (!stores.has(code)) stores.set(code, (await api.inventory.stores.create({ code, name })).id);
  }
  const main = stores.get("MAIN")!;
  const depot = stores.get("KW-DEPOT")!;

  /* ---------- the material invoice type (organizations seeded before it was a default do not have it) ---------- */
  const hasMaterials = licensed.includes("tariffs") && (await api.tariffs.invoiceTypes.list()).some((t) => t.code === "materials");
  if (licensed.includes("tariffs") && !hasMaterials) {
    await api.tariffs.invoiceTypes.create({ code: "materials", name: "Materials", appliesTo: "account", numbering: { prefix: "MAT-", width: 6, start: 1 } });
    console.log("Inventory seed: created the `materials` invoice type");
  }

  /* ---------- items; an item that exists is not touched (its stock was seeded with it) ---------- */
  const existing = new Map((await api.inventory.items.list({ limit: 200, offset: 0 })).map((i) => [i.code, i.id]));
  const billable = licensed.includes("billing") && licensed.includes("tariffs");
  const make = async (code: string, input: Parameters<Api["inventory"]["items"]["create"]>[0], then: (itemId: string) => Promise<void>) => {
    if (existing.has(code)) return;
    const created = await api.inventory.items.create(input);
    existing.set(code, created.id);
    outcome.items += 1;
    await then(created.id);
  };
  const receive = (n: number, itemId: string, storeId: string, quantity: string, unitCost: bigint) => api.inventory.stock.receive({ id: ID(n), itemId, storeId, quantity, unitCost });

  await make(
    "PIPE-25",
    { code: "PIPE-25", name: "HDPE pipe 25 mm", kind: "consumable", unit: "m", tracking: "quantity", meterModel: false, reorderLevel: "50", ownerUserId: null, chargeItemCode: billable ? "materials" : null, ...(billable ? { billable: true, pricingBasis: "sale_price" as const, salePrice: 35_000n } : {}) } as never,
    async (id) => {
      await receive(1, id, main, "400", 24_000n);
      await receive(2, id, depot, "120", 24_000n);
    },
  );
  await make("PTFE-TAPE", { code: "PTFE-TAPE", name: "PTFE tape", kind: "consumable", unit: "each", tracking: "quantity", meterModel: false, reorderLevel: "30", ownerUserId: null, chargeItemCode: null } as never, async (id) => {
    await receive(3, id, main, "200", 4_500n);
  });
  await make("CLAMP-25", { code: "CLAMP-25", name: "Saddle clamp 25 mm", kind: "fitting", unit: "each", tracking: "quantity", meterModel: false, reorderLevel: "20", ownerUserId: null, chargeItemCode: null } as never, async (id) => {
    await receive(4, id, main, "80", 38_000n);
  });
  // Below its reorder level: the nightly low-stock check raises a LOW_STOCK exception.
  await make("VALVE-GATE-25", { code: "VALVE-GATE-25", name: "Gate valve 25 mm", kind: "fitting", unit: "each", tracking: "quantity", meterModel: false, reorderLevel: "10", ownerUserId: null, chargeItemCode: null } as never, async (id) => {
    await receive(5, id, main, "6", 120_000n);
  });
  // A consumable drawn by two crews from the same store, each consuming part of what it holds.
  await make("SEALANT", { code: "SEALANT", name: "Pipe sealant", kind: "consumable", unit: "kg", tracking: "quantity", meterModel: false, reorderLevel: "5", ownerUserId: null, chargeItemCode: null } as never, async (id) => {
    await receive(6, id, main, "40.000", 85_000n);
    await api.inventory.stock.issue({ id: ID(7), itemId: id, storeId: main, holder: { kind: "crew", id: CREW_A }, quantity: "12.500" });
    await api.inventory.stock.issue({ id: ID(8), itemId: id, storeId: main, holder: { kind: "crew", id: CREW_B }, quantity: "8.000" });
    await api.inventory.stock.consume({ id: ID(9), itemId: id, from: { holder: { kind: "crew", id: CREW_A } }, quantity: "3.250" });
    await api.inventory.stock.consume({ id: ID(10), itemId: id, from: { holder: { kind: "crew", id: CREW_B } }, quantity: "1.750" });
  });
  await make("MTR-DN15", { code: "MTR-DN15", name: "DN15 water meter", kind: "fitting", unit: "each", tracking: "serial", meterModel: true, reorderLevel: "2", ownerUserId: null, chargeItemCode: null } as never, async (id) => {
    await api.inventory.serials.register({ itemId: id, storeId: main, units: SERIALS.map((serial, i) => ({ id: ID(20 + i), serial, unitCost: 450_000n })) });
    outcome.serials = SERIALS.length;
    if (cx.technicianId) await api.inventory.serials.issue({ id: ID(30), serial: SERIALS[0], holder: { kind: "user", id: cx.technicianId } });
  });

  /* ---------- pipe consumed on a job, charged to the customer ---------- */
  const pipe = existing.get("PIPE-25");
  if (pipe && billable && licensed.includes("work-orders") && licensed.includes("accounts")) {
    const accounts = await api.accounts.list({ limit: 200 });
    const mary = accounts.find((a) => a.customerName === "Mary Akinyi");
    const sp = mary ? (await api.accounts.servicePoints.list({ accountId: mary.id }))[0] : undefined;
    if (mary && sp) {
      const title = "Dev seed: replace the meter on Mary Akinyi's connection";
      let job = (await api.workOrders.list({ limit: 200 })).find((j) => j.title === title);
      if (!job) job = await api.workOrders.create({ kind: "meter_change", title, assetId: sp.id, assigneeId: cx.technicianId });
      const setting = (await api.config.list()).find((s) => s.key === "inventory.materialCharging");
      if (setting) await api.config.set({ key: setting.key, value: { enabled: true, invoiceTypeCode: "materials", ownerUserId: null }, expectedVersion: setting.version });
      await api.inventory.stock.consume({ id: ID(40), itemId: pipe, from: { storeId: main }, quantity: "3", workOrderId: job.id });
      await cx.drain();
      outcome.charged = (await api.inventory.charges.list({})).filter((c) => c.status === "charged").length;
    }
  }
  await api.inventory.lowStock.check();
  await cx.drain();
  return outcome;
}
