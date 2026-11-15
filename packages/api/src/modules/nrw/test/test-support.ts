import { createDatabase } from "@flowless/db";
import { startTestDatabase, tenants } from "@flowless/db/testing";
import { TRPCError } from "@trpc/server";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { createCaller } from "../../../root";
import { addMember, sessionOf, type Member } from "../../../test-support";

export async function expectCode(promise: Promise<unknown>, code: TRPCError["code"], message?: RegExp) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof TRPCError, `expected a TRPCError but got: ${String(err)}`);
    assert.equal(err.code, code, `${err.code}: ${err.message}`);
    if (message) assert.match(err.message, message);
    return;
  }
  assert.fail(`expected ${code} but the call succeeded`);
}

export const BANDS = [
  { from: 0, to: 20, rate: 9600n },
  { from: 20, to: null, rate: 13100n },
];
const SINCE = "2020-01-01";

/** 08:00 UTC on a date: inside the local day in any East African zone. */
export const at = (date: string) => new Date(`${date}T08:00:00Z`);

/** The February 2025 window every balance test uses: 28 days, readings on 31 Jan and 28 Feb. */
export const FEB = { from: "2025-02-01", to: "2025-02-28" };

/**
 * The NRW tests' environment on a private database.
 *  - A: Accounts, Tariffs, Billing, Metering and NRW, and NOT GIS (NF-31). owner (admin, all permissions), accountant (nrw:read),
 *    technician (captures readings), a limited accountant covering one DMA, a route-only accountant.
 *  - B: the same, one owner. C: Accounts, Tariffs, Billing and Metering without NRW. D: Accounts and Metering and NRW, no Billing or Tariffs.
 */
export async function setupNrwEnv() {
  const t = await startTestDatabase();
  const pool = createDatabase(t.urlFor("flowless_api"), { max: 8 });
  const orgC = randomUUID();
  const orgD = randomUUID();
  for (const [id, name] of [[orgC, "Org C"], [orgD, "Org D"]] as const) {
    await t.admin.execute(sql`insert into auth.organization (id, name, slug, created_at) values (${id}, ${name}, ${`org-${id}`}, now())`);
  }
  await setEntitlements(t.app, tenants.a.id, ["accounts", "tariffs", "billing", "metering", "nrw"]);
  await setEntitlements(t.app, tenants.b.id, ["accounts", "tariffs", "billing", "metering", "nrw"]);
  await setEntitlements(t.app, orgC, ["accounts", "tariffs", "billing", "metering"]);
  await setEntitlements(t.app, orgD, ["accounts", "metering", "nrw"]);
  const members = {
    admin: await addMember(t, tenants.a.id, "owner"),
    accountant: await addMember(t, tenants.a.id, "accountant"),
    technician: await addMember(t, tenants.a.id, "technician"),
    limited: await addMember(t, tenants.a.id, "accountant"),
    routeOnly: await addMember(t, tenants.a.id, "accountant"),
    clerk: await addMember(t, tenants.a.id, "clerk"),
    outsider: await addMember(t, tenants.b.id, "owner"),
    bare: await addMember(t, orgC, "owner"),
    noBilling: await addMember(t, orgD, "owner"),
  };
  const as = (m: Member) => createCaller({ db: pool.db, session: sessionOf(m) });
  const admin = as(members.admin);

  const tariff = await admin.tariffs.create({ name: "Domestic", type: "increasing_block", content: { type: "increasing_block", bands: BANDS } });
  await admin.tariffs.addVersion({ tariffId: tariff.id, content: { type: "increasing_block", bands: BANDS }, effectiveFrom: SINCE });
  const standing = await admin.tariffs.chargeItems.create({ code: "standing", name: "Standing charge", type: "recurring", amount: 10_000n });
  await admin.tariffs.chargeItems.addAmountVersion({ chargeItemId: standing.id, amount: 10_000n, effectiveFrom: SINCE });
  const domestic = await admin.tariffs.categories.create({ code: "domestic", name: "Domestic" });
  await admin.tariffs.categories.assignTariff({ categoryId: domestic.id, tariffId: tariff.id, standingChargeItemId: standing.id, effectiveFrom: SINCE });
  const kiosk = await admin.tariffs.categories.create({ code: "kiosk", name: "Kiosk" });
  await admin.tariffs.categories.assignTariff({ categoryId: kiosk.id, tariffId: tariff.id, standingChargeItemId: standing.id, effectiveFrom: SINCE });
  const invoiceType = await admin.tariffs.invoiceTypes.create({ code: "water_bill", name: "Water bill", appliesTo: "account", numbering: { prefix: "INV-", width: 6, start: 1 } });

  const scheme = await admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" });
  const route = await admin.hierarchy.createRoute({ code: "R1", name: "Route 1" });
  let n = 0;
  const key = (prefix = "k") => `${prefix}-${++n}-${randomUUID().slice(0, 8)}`;

  async function newDma(name = "DMA") {
    return (await admin.hierarchy.createArea({ level: "dma", code: `D-${randomUUID().slice(0, 5)}`, name, parentId: scheme.id })).id;
  }

  /** An ACTIVE account of a category with one service point in a DMA (the owner overrides the activation gates). */
  async function newAccount(dmaId: string, category: "domestic" | "kiosk" = "domestic", { active = true }: { active?: boolean } = {}) {
    const customer = await admin.accounts.customers.create({ type: "person", name: `Customer ${randomUUID().slice(0, 6)}` });
    const account = await admin.accounts.create({ customerId: customer.id, categoryId: category === "domestic" ? domestic.id : kiosk.id });
    const sp = await admin.accounts.servicePoints.create({ accountId: account.id, address: "Plot 1", schemeId: scheme.id, dmaId, routeId: route.id });
    if (active) await admin.accounts.activate({ accountId: account.id, reason: "Test", override: true });
    return { accountId: account.id, servicePointId: sp.id, customerId: customer.id, category: category === "domestic" ? domestic.id : kiosk.id };
  }

  /** A customer meter on the account's service point with a baseline reading, so a bill can follow. */
  async function meterAccount(a: { servicePointId: string }, installedOn = "2025-01-10") {
    const m = (await admin.metering.meters.register({ serial: `C-${++n}-${randomUUID().slice(0, 6)}`, dialDigits: 8 })).meter;
    await admin.metering.installations.install({ meterId: m.id, servicePointId: a.servicePointId, installedAt: at(installedOn), initialReading: { value: 100 } });
    return m;
  }

  /** A bulk meter of a DMA on its own account's service point (a measuring point at the inlet), with a baseline reading on 31 Jan 2025. */
  async function bulkMeter(dmaId: string, direction: "inlet" | "outlet", baseline = 1_000, dailyRate = 35, installedOn = "2025-01-30") {
    const pointAccount = await newAccount(dmaId, "kiosk");
    const m = (await admin.metering.meters.register({ serial: `B-${++n}-${randomUUID().slice(0, 6)}`, dialDigits: 8, kind: "bulk", dmaId, direction })).meter;
    await admin.metering.installations.install({ meterId: m.id, servicePointId: pointAccount.servicePointId, installedAt: at(installedOn), initialReading: { value: Math.max(baseline - dailyRate, 0) } });
    await admin.metering.readings.record({ meterId: m.id, value: baseline, readAt: at("2025-01-31"), source: "technician" });
    return { meter: m, ...pointAccount };
  }
  const readBulk = (meterId: string, value: number, date: string) => admin.metering.readings.record({ meterId, value, readAt: at(date), source: "technician" });

  const usage = (accountId: string, categoryId: string, over: Record<string, unknown> = {}) => ({
    idempotencyKey: key("bill"),
    accountId,
    categoryId,
    invoiceTypeId: invoiceType.id,
    period: "2025-02",
    reading: { dial: 110 },
    readings: [{ period: "2025-01", kind: "actual" as const, dial: 100 }],
    ...over,
  });
  /** An actual bill of `units` for February 2025. */
  const billActual = (a: { accountId: string; category: string }, units: number) => admin.billing.invoices.issueUsage(usage(a.accountId, a.category, { reading: { dial: 100 + units } }) as never);
  /** An estimated bill of `units` for February 2025. */
  const billEstimate = (a: { accountId: string; category: string }, units: number) => admin.billing.invoices.issueUsage(usage(a.accountId, a.category, { reading: { units } }) as never);

  return {
    t,
    pool,
    orgA: tenants.a.id,
    orgB: tenants.b.id,
    orgC,
    orgD,
    members,
    as,
    admin,
    accountant: () => as(members.accountant),
    technician: () => as(members.technician),
    limited: () => as(members.limited),
    routeOnly: () => as(members.routeOnly),
    clerk: () => as(members.clerk),
    outsider: () => as(members.outsider),
    bare: () => as(members.bare),
    noBilling: () => as(members.noBilling),
    scheme,
    route,
    categories: { domestic: domestic.id, kiosk: kiosk.id },
    newDma,
    newAccount,
    meterAccount,
    bulkMeter,
    readBulk,
    billActual,
    billEstimate,
    /** The input of a usage bill for the account (February 2025 and a dial of 110 unless overridden). */
    billInput: (a: { accountId: string; category: string }, over: Record<string, unknown> = {}) => usage(a.accountId, a.category, over),
    invoiceTypeId: invoiceType.id,
    key,
  };
}
export type NrwEnv = Awaited<ReturnType<typeof setupNrwEnv>>;
