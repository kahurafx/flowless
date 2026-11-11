import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { drainOutbox } from "../../../kernel/events";
import { runJobs } from "../../../kernel/jobs";
import { consumers, jobs } from "../../../wiring";
import { expectCode, setupBillingEnv, type BillingEnv } from "../../billing/test/test-support";

/*
 * Phase 8 M5, Q-08: an active metered account with no trusted last reading is held NO_BASELINE (an exception with an
 * owner and an age); the billing run does not guess its consumption; its first verified reading becomes the baseline
 * and is not billed; the next cycle bills normally.
 */

let env: BillingEnv;
let schemeId: string;
let routeId: string;
const at = (iso: string) => new Date(`${iso}T08:00:00Z`);

beforeAll(async () => {
  env = await setupBillingEnv({ metering: true });
  await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "billing", "metering", "migration"]);
  schemeId = (await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" })).id;
  routeId = (await env.admin.hierarchy.createRoute({ code: "R-NB", name: "Route" })).id;
  const current = (await env.admin.config.list()).find((s) => s.key === "billing.policy");
  await env.admin.config.set({ key: "billing.policy", value: { ...(current?.value as object), usageInvoiceTypeCode: "water_bill" }, expectedVersion: current?.version ?? 0 });
});
afterAll(() => env?.t.stop());

/** An account with a meter installed and no reading at all, as an import without last_readings leaves it. */
async function meteredAccount(options: { activate: boolean; readings?: [string, number][] }) {
  const customer = await env.admin.accounts.customers.create({ type: "person", name: `Holder ${randomUUID().slice(0, 6)}` });
  const acct = await env.admin.accounts.create({ customerId: customer.id, categoryId: env.categoryId });
  if (options.activate) await env.admin.accounts.activate({ accountId: acct.id, reason: "Test", override: true });
  const sp = await env.admin.accounts.servicePoints.create({ accountId: acct.id, address: "Plot 1", schemeId, routeId, connectionStatus: options.activate ? "CONNECTED" : "DISCONNECTED" });
  const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
  await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: sp.id, installedAt: at("2024-12-01") });
  for (const [date, value] of options.readings ?? []) await env.admin.metering.readings.record({ meterId: meter.id, value, readAt: at(date), source: "technician" });
  return { accountId: acct.id, meterId: meter.id };
}

const drainEvents = () => drainOutbox(env.t.app, consumers);
const drainJobs = async () => {
  for (let i = 0; i < 50; i++) if ((await runJobs(env.t.app, jobs, { batch: 100 })).claimed === 0) return;
};
const holds = () => env.rows<{ dedupe_key: string; status: string; owner_user_id: string | null; raised_at: Date; occurrences: number; type: string }>(sql`
  select dedupe_key, status, owner_user_id, raised_at, occurrences, type from kernel.exception where dedupe_key like 'migration.no_baseline:%' order by raised_at`);
const documents = (accountId: string) => env.rows<{ total: string }>(sql`select total::text from billing.document where account_id = ${accountId} and kind = 'invoice'`);

async function runCycle(period: string) {
  const opened = await env.admin.billing.cycles.open({ routeId, period });
  const cycleId = opened.cycle.id;
  for (const to of ["reading_window", "validation", "estimation", "calculation"] as const) await env.admin.billing.cycles.advance({ cycleId, to });
  await drainJobs();
  return Object.fromEntries((await env.admin.billing.cycles.accounts({ cycleId, limit: 500 })).rows.map((r) => [r.accountId, r]));
}

describe("NO_BASELINE hold (Q-08)", () => {
  let held: Awaited<ReturnType<typeof meteredAccount>>;
  let fine: Awaited<ReturnType<typeof meteredAccount>>;
  let inactive: Awaited<ReturnType<typeof meteredAccount>>;

  it("holds an active metered account with no trusted reading, with an owner and an age, once", async () => {
    held = await meteredAccount({ activate: true });
    fine = await meteredAccount({ activate: true, readings: [["2024-12-31", 105], ["2025-01-31", 115]] });
    inactive = await meteredAccount({ activate: false });

    const first = await env.admin.migration.baseline.scan();
    expect(first).toMatchObject({ metering: true, resolved: 0 });
    expect(first.held.map((h) => [h.accountId, h.newlyRaised])).toEqual([[held.accountId, true]]);

    const queue = await holds();
    expect(queue).toMatchObject([{ dedupe_key: `migration.no_baseline:${held.accountId}`, status: "open", type: "NO_BASELINE", owner_user_id: env.members.admin.userId, occurrences: 1 }]);
    expect(new Date(queue[0]!.raised_at).getTime()).toBeGreaterThan(0);

    // Running it again is safe: the same hold, not a second one, no extra occurrence.
    const again = await env.admin.migration.baseline.scan();
    expect(again.held.map((h) => h.newlyRaised)).toEqual([false]);
    expect(await holds()).toMatchObject([{ occurrences: 1, status: "open" }]);
    // The account with a baseline and the one that is not billed for consumption are not held.
    expect(queue.map((q) => q.dedupe_key)).not.toContain(`migration.no_baseline:${fine.accountId}`);
    expect(queue.map((q) => q.dedupe_key)).not.toContain(`migration.no_baseline:${inactive.accountId}`);
  });

  it("the billing run does not bill the held account's usage and does not guess it", async () => {
    const o = await runCycle("2025-01");
    expect(o[held.accountId]).toMatchObject({ outcome: "exception", reason: expect.stringMatching(/NO_BASELINE/) });
    expect(await documents(held.accountId)).toEqual([]);
    expect(o[fine.accountId]).toMatchObject({ outcome: expect.stringMatching(/billed|excluded/) });
  });

  it("its first verified reading becomes the baseline, is not billed, and ends the hold by itself", async () => {
    await env.admin.metering.readings.record({ meterId: held.meterId, value: 50, readAt: at("2025-02-27"), source: "technician" });
    await drainEvents();
    expect(await holds()).toMatchObject([{ status: "resolved" }]);
    const o = await runCycle("2025-02");
    expect(o[held.accountId]).toMatchObject({ outcome: "excluded", reason: expect.stringMatching(/baseline/i) });
    expect(await documents(held.accountId)).toEqual([]);
    // The exception queue shows nothing held any more.
    expect((await env.admin.migration.baseline.scan()).held).toEqual([]);
  });

  it("the next cycle after the baseline bills normally from it", async () => {
    await env.admin.metering.readings.record({ meterId: held.meterId, value: 70, readAt: at("2025-03-27"), source: "technician" });
    const o = await runCycle("2025-03");
    expect(o[held.accountId]).toMatchObject({ outcome: "billed" });
    // 20 units from the baseline of 50: 6 at 82.50, 14 at 96.00, plus the 150.00 standing charge (minor units).
    expect(await documents(held.accountId)).toEqual([{ total: String(6n * 8250n + 14n * 9600n + 15_000n) }]);
  });

  it("a hold that no longer applies is resolved by the next scan", async () => {
    const late = await meteredAccount({ activate: true });
    expect((await env.admin.migration.baseline.scan()).held.map((h) => h.accountId)).toEqual([late.accountId]);
    // The reading is recorded but the consumer has not run: the sweep closes the hold on its own.
    await env.admin.metering.readings.record({ meterId: late.meterId, value: 10, readAt: at("2025-03-10"), source: "technician" });
    expect(await env.admin.migration.baseline.scan()).toMatchObject({ held: [], resolved: 1 });
  });

  it("needs migration:run and the Metering and Migration licences", async () => {
    await expectCode(env.cashier().migration.baseline.scan(), "FORBIDDEN");
    await expectCode(env.outsider().migration.baseline.scan(), "NOT_FOUND");
    // Without Metering the scan has nothing to look at and breaks nothing.
    await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "billing", "migration"]);
    expect(await env.admin.migration.baseline.scan()).toEqual({ metering: false, held: [], resolved: 0 });
    await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "billing", "metering", "migration"]);
  });
});
