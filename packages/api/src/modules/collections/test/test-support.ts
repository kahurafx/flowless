import { createDatabase } from "@flowless/db";
import { startTestDatabase, tenants } from "@flowless/db/testing";
import { activationConfigSchema } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { createCaller } from "../../../root";
import { addMember, sessionOf, type Member } from "../../../test-support";
import { activationSetting } from "../../accounts";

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

const BANDS = [
  { from: 0, to: 6, rate: 8250n },
  { from: 6, to: 20, rate: 9600n },
  { from: 20, to: null, rate: 11000n },
];
const SINCE = "2020-01-01";

/**
 * The Collections tests' environment (a module may not import another module's test files, so this is a trimmed
 * copy of the Payments one). Organization A has Accounts, Tariffs, Billing and Collections; B the same; C only
 * Accounts and Tariffs. Tariffs effective from 2020 so any 2025 period prices.
 */
export async function setupCollectionsEnv() {
  const t = await startTestDatabase();
  const pool = createDatabase(t.urlFor("flowless_api"), { max: 8 });
  const orgC = randomUUID();
  await t.admin.execute(sql`insert into auth.organization (id, name, slug, created_at) values (${orgC}, 'Org C', ${`org-${orgC}`}, now())`);
  const BASE = ["accounts", "tariffs", "billing", "collections"] as const;
  await setEntitlements(t.app, tenants.a.id, [...BASE]);
  await setEntitlements(t.app, tenants.b.id, [...BASE]);
  await setEntitlements(t.app, orgC, ["accounts", "tariffs"]);
  const members = {
    admin: await addMember(t, tenants.a.id, "owner"),
    collector: await addMember(t, tenants.a.id, "collector"),
    manager: await addMember(t, tenants.a.id, "manager"),
    clerk: await addMember(t, tenants.a.id, "clerk"),
    outsider: await addMember(t, tenants.b.id, "owner"),
    bare: await addMember(t, orgC, "owner"),
  };
  const as = (m: Member) => createCaller({ db: pool.db, session: sessionOf(m) });
  const admin = as(members.admin);

  const tariff = await admin.tariffs.create({ name: "Domestic", type: "increasing_block", content: { type: "increasing_block", bands: BANDS } });
  await admin.tariffs.addVersion({ tariffId: tariff.id, content: { type: "increasing_block", bands: BANDS }, effectiveFrom: SINCE });
  const standing = await admin.tariffs.chargeItems.create({ code: "standing", name: "Standing charge", type: "recurring", amount: 15_000n });
  await admin.tariffs.chargeItems.addAmountVersion({ chargeItemId: standing.id, amount: 15_000n, effectiveFrom: SINCE });
  const category = await admin.tariffs.categories.create({ code: "domestic", name: "Domestic" });
  await admin.tariffs.categories.assignTariff({ categoryId: category.id, tariffId: tariff.id, standingChargeItemId: standing.id, effectiveFrom: SINCE });
  const invoiceType = await admin.tariffs.invoiceTypes.create({ code: "water_bill", name: "Water bill", appliesTo: "account", numbering: { prefix: "INV-", width: 6, start: 1 } });

  // Accounts activate without gates here; the lifecycle is not under test.
  const current = (await admin.config.list()).find((s) => s.key === activationSetting.key)!;
  await admin.config.set({
    key: activationSetting.key,
    value: activationConfigSchema.parse({ gates: { payment_threshold: { enabled: false }, meter_installed: { enabled: false }, initial_reading: { enabled: false } } }),
    expectedVersion: current.version,
  });
  const scheme = await admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" });
  const zone = (await admin.hierarchy.createArea({ level: "zone", code: "Z1", name: "Zone 1", parentId: scheme.id })).id;

  let n = 0;
  const key = (prefix = "key") => `${prefix}-${++n}-${randomUUID().slice(0, 8)}`;

  /** An active account with a name and optionally a phone, and one bill issued today (due today) for `period`. */
  async function account(over: { phone?: string; zoneId?: string } = {}) {
    const customer = await admin.accounts.customers.create({
      type: "person",
      name: `Holder ${randomUUID().slice(0, 6)}`,
      contacts: over.phone ? [{ channel: "phone", value: over.phone, kind: "personal", isPrimary: true }] : [],
    });
    const a = await admin.accounts.create({ customerId: customer.id });
    await admin.accounts.activate({ accountId: a.id, reason: "Test" });
    await admin.accounts.servicePoints.create({ accountId: a.id, address: "Plot 1", location: { lat: -1.2, lng: 36.9 }, zoneId: over.zoneId ?? zone, connectionStatus: "CONNECTED" });
    return a;
  }

  /** A bill for the account, issued today and due today unless `dueOn` is given; returns its document. */
  async function bill(accountId: string, period = "2025-02", over: Record<string, unknown> = {}) {
    const issued = await admin.billing.invoices.issueUsage({
      idempotencyKey: key("bill"),
      accountId,
      categoryId: category.id,
      invoiceTypeId: invoiceType.id,
      period,
      reading: { dial: 110 },
      readings: [{ period: "2025-01", kind: "actual" as const, dial: 100 }],
      ...over,
    } as never);
    if (issued.outcome !== "issued") throw new Error("setup bill not issued");
    return issued.document;
  }

  return {
    t,
    pool,
    orgA: tenants.a.id,
    orgB: tenants.b.id,
    orgC,
    members,
    as,
    admin,
    collector: () => as(members.collector),
    manager: () => as(members.manager),
    zone,
    schemeId: scheme.id,
    clerk: () => as(members.clerk),
    outsider: () => as(members.outsider),
    bare: () => as(members.bare),
    categoryId: category.id,
    account,
    bill,
    key,
    rows: async <T = Record<string, unknown>>(query: ReturnType<typeof sql>) => (await t.admin.execute(query)) as unknown as T[],
  };
}

export type CollectionsEnv = Awaited<ReturnType<typeof setupCollectionsEnv>>;
