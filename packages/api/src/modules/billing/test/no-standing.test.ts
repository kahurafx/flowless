import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runJobs } from "../../../kernel/jobs";
import { jobs } from "../../../wiring";
import { expectCode, setupBillingEnv, type BillingEnv } from "./test-support";

// B-12, T-04 (UAT U-412): a category without a standing charge or meter rent bills and disconnects, with no line it cannot cite.

let env: BillingEnv;
let schemeId: string;
let feeItem: string;
let rentItem: string;
// Made before any bill: a bill closes its period for later dated tariff changes (T-03).
let bare: string;
let rentOnly: string;
let unpriced: string;
const at = (iso: string) => new Date(`${iso}T08:00:00Z`);
const SINCE = "2020-01-01";

beforeAll(async () => {
  env = await setupBillingEnv({ metering: true });
  schemeId = (await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" })).id;
  const current = (await env.admin.config.list()).find((s) => s.key === "billing.policy");
  await env.admin.config.set({ key: "billing.policy", value: { ...(current?.value as object), usageInvoiceTypeCode: "water_bill" }, expectedVersion: current?.version ?? 0 });
  feeItem = await item("turn_off", "fee", 50_000n);
  rentItem = await item("rent", "recurring", 5_000n);
  bare = await category();
  rentOnly = await category({ meterRentItemId: rentItem });
  unpriced = await category({ standingChargeItemId: await item("unpriced", "recurring") });
});
afterAll(() => env?.t.stop());

async function item(code: string, type: "fee" | "recurring", amount?: bigint) {
  const made = await env.admin.tariffs.chargeItems.create({ code, name: code, type, ...(amount !== undefined ? { amount } : {}) });
  if (amount !== undefined) await env.admin.tariffs.chargeItems.addAmountVersion({ chargeItemId: made.id, amount, effectiveFrom: SINCE });
  return made.id;
}
async function category(charges: { standingChargeItemId?: string; meterRentItemId?: string } = {}) {
  const made = await env.admin.tariffs.categories.create({ code: `c_${randomUUID().slice(0, 6)}`, name: "Reseller" });
  await env.admin.tariffs.categories.assignTariff({ categoryId: made.id, tariffId: env.tariffId, ...charges, effectiveFrom: SINCE });
  return made.id;
}
async function account(categoryId: string) {
  const routeId = (await env.admin.hierarchy.createRoute({ code: `R-${randomUUID().slice(0, 6)}`, name: "Route" })).id;
  const customer = await env.admin.accounts.customers.create({ type: "person", name: "Holder" });
  const acct = await env.admin.accounts.create({ customerId: customer.id, categoryId });
  await env.admin.accounts.activate({ accountId: acct.id, reason: "Test", override: true });
  const sp = await env.admin.accounts.servicePoints.create({ accountId: acct.id, address: "Plot 1", schemeId, routeId, connectionStatus: "CONNECTED" });
  const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
  await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: sp.id, installedAt: at("2024-12-01"), initialReading: { value: 100 } });
  await env.admin.metering.readings.record({ meterId: meter.id, value: 115, readAt: at("2025-01-31"), source: "technician" });
  await env.admin.metering.readings.record({ meterId: meter.id, value: 130, readAt: at("2025-02-27"), source: "technician" });
  return { accountId: acct.id, routeId };
}
const disconnect = (accountId: string, id: string = randomUUID()) =>
  env.admin.billing.disconnections.disconnect({ id, accountId, dial: 140, readAt: at("2025-03-10"), reason: "Non-payment", turnOffFeeChargeItemId: feeItem });
const documents = async (accountId: string) => Number((await env.rows<{ n: string }>(sql`select count(*)::text n from billing.document where account_id = ${accountId}`))[0]!.n);

describe("a category without a standing charge", () => {
  it("disconnects with consumption and the turn-off fee, once", async () => {
    const a = await account(bare);
    const id = randomUUID();
    const done = await disconnect(a.accountId, id);
    expect(done).toMatchObject({ finalBillOutcome: "issued", account: { serviceStatus: "DISCONNECTED" } });
    expect(done.finalBill!.lines.map((l) => l.lineType).sort()).toEqual(["consumption", "fee"]);
    expect(done.finalBill!.total).toBe(done.finalBill!.lines.reduce((s, l) => s + l.amount, 0n));
    expect(await disconnect(a.accountId, id)).toMatchObject({ replayed: true });
    expect(await documents(a.accountId)).toBe(1);
  });

  it("bills in a cycle", async () => {
    const a = await account(bare);
    const cycleId = (await env.admin.billing.cycles.open({ routeId: a.routeId, period: "2025-02" })).cycle.id;
    for (const to of ["reading_window", "validation", "estimation", "calculation"] as const) await env.admin.billing.cycles.advance({ cycleId, to });
    for (let i = 0; i < 20; i++) if ((await runJobs(env.t.app, jobs, { batch: 100 })).claimed === 0) break;
    const row = (await env.admin.billing.cycles.accounts({ cycleId, limit: 50 })).rows.find((r) => r.accountId === a.accountId)!;
    expect(row).toMatchObject({ outcome: "billed" });
    expect((await env.admin.billing.documents.get({ id: row.documentId! })).lines.map((l) => l.lineType)).toEqual(["consumption"]);
  });

  it("with only meter rent, cites the rent item and its amount", async () => {
    const a = await account(rentOnly);
    const done = await disconnect(a.accountId);
    const line = done.finalBill!.lines.find((l) => l.lineType === "standing")!;
    expect(line).toMatchObject({ amount: 5_000n, chargeItemId: rentItem });
    expect(line.chargeItemAmountId).toBeTruthy();
  });

  it("holds the bill, in plain words, when the assigned item has no amount in force", async () => {
    const a = await account(unpriced);
    await expectCode(disconnect(a.accountId), "PRECONDITION_FAILED", /MISSING_TARIFF.*no amount in force/);
    expect(await documents(a.accountId)).toBe(0);
  });

  it("a standing-only bill with nothing to charge is skipped, not an error", async () => {
    const result = await env.admin.billing.invoices.issueUsage(env.usage(env.newAccount(), { categoryId: bare, reading: {}, disposition: "standing_only" }) as never);
    expect(result).toMatchObject({ outcome: "skipped", code: "NOTHING_TO_CHARGE" });
  });
});
