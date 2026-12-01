import { todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setEntitlements } from "./kernel/entitlement-store";
import { drainOutbox, replayEvents } from "./kernel/events";
import { setupBillingEnv, type BillingEnv } from "./modules/billing/test/test-support";
import { addMember } from "./test-support";
import { consumers } from "./wiring";

/*
 * B-12, step 2: the field flow (a completed disconnection or reconnection job) goes through Billing's final-bill
 * interface. Work Orders -> event -> Accounts' consumer (guard, then Billing's applier) -> Metering, Billing, Accounts.
 * The Billing functions themselves are proven in modules/billing/test/final-bills.test.ts; here it is the wiring.
 */

let env: BillingEnv;
let tech: Awaited<ReturnType<typeof addMember>>;
let schemeId: string;
const today = todayIn("Africa/Nairobi");
const FULL = ["accounts", "tariffs", "billing", "metering", "work-orders"] as const;
/** The last day of the month `back` months before this one. */
const monthEnd = (back: number) => {
  const now = new Date(`${today}T08:00:00Z`);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back + 1, 0, 8));
};
const drain = () => drainOutbox(env.t.app, consumers);
const technician = () => env.as(tech);
const rows = <T = Record<string, any>>(q: ReturnType<typeof sql>) => env.rows<T>(q); // eslint-disable-line @typescript-eslint/no-explicit-any
const count = async (q: ReturnType<typeof sql>) => Number((await rows<{ n: string }>(q))[0]!.n);

async function setFinal(value: { timing: "immediate" | "review"; turnOffFeeChargeItemCode?: string | null }) {
  const current = (await env.admin.config.list()).find((s) => s.key === "billing.finalBill");
  await env.admin.config.set({ key: "billing.finalBill", value, expectedVersion: current?.version ?? 0 });
}

beforeAll(async () => {
  env = await setupBillingEnv({ metering: true });
  tech = await addMember(env.t, env.orgA, "technician");
  schemeId = (await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" })).id;
  const policy = (await env.admin.config.list()).find((s) => s.key === "billing.policy");
  await env.admin.config.set({ key: "billing.policy", value: { ...(policy?.value as object), usageInvoiceTypeCode: "water_bill" }, expectedVersion: policy?.version ?? 0 });
  const fee = await env.admin.tariffs.chargeItems.create({ code: "turn_off", name: "Turn-off fee", type: "fee", amount: 50_000n });
  await env.admin.tariffs.chargeItems.addAmountVersion({ chargeItemId: fee.id, amount: 50_000n, effectiveFrom: "2020-01-01" });
});
afterAll(() => env?.t.stop());
beforeEach(async () => {
  await setEntitlements(env.t.app, env.orgA, [...FULL]);
  await setFinal({ timing: "immediate", turnOffFeeChargeItemCode: "turn_off" });
});

/** A metered account with readings a month apart (so none looks high after a short February), so a final dial of 140 bills 10 units. */
async function account() {
  const routeId = (await env.admin.hierarchy.createRoute({ code: `R-${randomUUID().slice(0, 6)}`, name: "Route" })).id;
  const customer = await env.admin.accounts.customers.create({ type: "person", name: `Holder ${randomUUID().slice(0, 6)}` });
  const acct = await env.admin.accounts.create({ customerId: customer.id, categoryId: env.categoryId });
  await env.admin.accounts.activate({ accountId: acct.id, reason: "Test", override: true });
  const sp = await env.admin.accounts.servicePoints.create({ accountId: acct.id, address: "Plot 1", schemeId, routeId, connectionStatus: "CONNECTED" });
  const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
  await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: sp.id, installedAt: monthEnd(3), initialReading: { value: 100 } });
  for (const [back, value] of [[2, 115], [1, 130]] as const) await env.admin.metering.readings.record({ meterId: meter.id, value, readAt: monthEnd(back), source: "technician" });
  return { accountId: acct.id, servicePointId: sp.id };
}

async function complete(kind: "disconnection" | "reconnection", servicePointId: string, capture: Record<string, unknown>) {
  const job = await env.admin.workOrders.create({ kind, title: `${kind} ${randomUUID().slice(0, 6)}`, assetId: servicePointId, assigneeId: tech.userId });
  if (kind === "disconnection") {
    await env.t.admin.execute(
      sql`insert into kernel.file (id, organization_id, subject_kind, subject_id, file_name, storage_key, mime_type, size_bytes, status, uploaded_by_user_id) values (${randomUUID()}, ${env.orgA}, 'work_order', ${job.id}, 'p.jpg', ${`${env.orgA}/${randomUUID()}`}, 'image/jpeg', 1000, 'uploaded', ${tech.userId})`,
    );
  }
  const done = await technician().workOrders.transition({ eventId: randomUUID(), workOrderId: job.id, action: { type: "complete", outcome: "done", capture }, position: { latitude: -1.2, longitude: 36.9 } });
  expect(done.outcome).toBe("applied");
  await drain();
  return job;
}

const serviceStatus = async (accountId: string) => (await rows<{ service_status: string }>(sql`select service_status from accounts.account where id = ${accountId}`))[0]!.service_status;
const finalDocs = (accountId: string) => count(sql`select count(*)::text n from billing.document where account_id = ${accountId} and final_bill`);
const pendingRows = (accountId: string) => count(sql`select count(*)::text n from billing.final_bill_pending where account_id = ${accountId}`);
const commands = (accountId: string, kind: string) => count(sql`select count(*)::text n from accounts.account_command where account_id = ${accountId} and kind = ${kind}`);
const openExceptions = async (type: string) => rows(sql`select dedupe_key, title, detail from kernel.exception where organization_id = ${env.orgA} and type = ${type} and status <> 'resolved'`);
const cases = (accountId: string) => count(sql`select count(*)::text n from billing.revenue_case where account_id = ${accountId} and kind = 'illegal_consumption'`);
async function replayAll() {
  for (const c of consumers.filter((c) => c.name.startsWith("accounts.") || c.name.startsWith("billing.") || c.name.startsWith("collections."))) await replayEvents(env.t.app, c, { organizationId: env.orgA });
}

describe("field disconnection with Billing licensed", () => {
  it("a dial bills the final bill once, applies the status once, and a replay changes nothing", async () => {
    const a = await account();
    await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: { dial: 140 } });
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
    expect(await finalDocs(a.accountId)).toBe(1);
    expect(await pendingRows(a.accountId)).toBe(0);
    expect(await commands(a.accountId, "disconnect_service")).toBe(1);
    const [cmd] = await env.admin.accounts.commands.list({ accountId: a.accountId });
    expect(cmd).toMatchObject({ kind: "disconnect_service", reasonCode: "work_order_disconnection", actorUserId: tech.userId });
    const total = (await rows<{ total: string }>(sql`select total::text from billing.document where account_id = ${a.accountId} and final_bill`))[0]!.total;
    expect(total).toBe(String(6n * 8250n + 4n * 9600n + 15_000n + 50_000n));
    expect(await openExceptions("FINAL_BILL_PENDING")).toEqual([]);
    expect(await openExceptions("SERVICE_JOB_NOT_APPLIED")).toEqual([]);

    await replayAll();
    expect(await finalDocs(a.accountId)).toBe(1);
    expect(await pendingRows(a.accountId)).toBe(0);
    expect(await commands(a.accountId, "disconnect_service")).toBe(1);
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
    expect(await openExceptions("SERVICE_JOB_NOT_APPLIED")).toEqual([]);
  });

  it("no dial: the supply is disconnected, the final bill waits (no_dial) and the exception tells the office", async () => {
    const a = await account();
    await complete("disconnection", a.servicePointId, { method: "valve_closed" });
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
    expect(await finalDocs(a.accountId)).toBe(0);
    const [item] = await env.admin.billing.finalBills.list({ status: "pending", accountId: a.accountId });
    expect(item).toMatchObject({ reason: "no_dial", status: "pending" });
    expect((await openExceptions("FINAL_BILL_PENDING")).map((e) => e.dedupe_key)).toContain(`final_pending:${item!.id}`);
    await replayAll();
    expect(await pendingRows(a.accountId)).toBe(1);
    expect(await commands(a.accountId, "disconnect_service")).toBe(1);
  });

  it("review timing leaves the bill pending (review_mode) and the supply disconnected", async () => {
    await setFinal({ timing: "review", turnOffFeeChargeItemCode: "turn_off" });
    const a = await account();
    await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: { dial: 140 } });
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
    expect(await finalDocs(a.accountId)).toBe(0);
    const [item] = await env.admin.billing.finalBills.list({ status: "pending", accountId: a.accountId });
    expect(item).toMatchObject({ reason: "review_mode", dial: 140 });
    await replayAll();
    expect(await pendingRows(a.accountId)).toBe(1);
  });

  it("a refused reading (lower than the last) is pending (reading_blocked), supply disconnected", async () => {
    const a = await account();
    await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: { dial: 90, rollover: false } });
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
    const [item] = await env.admin.billing.finalBills.list({ status: "pending", accountId: a.accountId });
    expect(item).toMatchObject({ reason: "reading_blocked", dial: 90 });
    expect(await finalDocs(a.accountId)).toBe(0);
  });

  it("a dial the meter cannot show is refused by Metering outright, yet the supply is disconnected and the bill queued (reason other)", async () => {
    const a = await account();
    const notApplied = (await openExceptions("SERVICE_JOB_NOT_APPLIED")).length;
    await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: { dial: 123_456 } });
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
    const [item] = await env.admin.billing.finalBills.list({ status: "pending", accountId: a.accountId });
    expect(item).toBeDefined();
    expect(await finalDocs(a.accountId)).toBe(0);
    expect((await openExceptions("SERVICE_JOB_NOT_APPLIED")).length).toBe(notApplied);
    expect(await commands(a.accountId, "disconnect_service")).toBe(1);
  });

  it("a bare number in the capture (the first schema) still works", async () => {
    const a = await account();
    await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: 140 });
    expect(await finalDocs(a.accountId)).toBe(1);
  });
});

describe("the disconnection job's photo is the final reading's evidence (M-04)", () => {
  const finalReadingOf = async (accountId: string) =>
    (await rows<{ id: string; photo_file_id: string | null }>(sql`select id, photo_file_id from metering.reading where account_id = ${accountId} and purpose = 'final' order by recorded_at desc limit 1`))[0]!;
  const evidence = async (accountId: string, jobId: string) => {
    const reading = await finalReadingOf(accountId);
    const [photo] = await rows<{ id: string }>(sql`select id from kernel.file where subject_id = ${jobId}`);
    expect(reading.photo_file_id).toBe(photo!.id);
    expect(await env.admin.metering.readings.photo({ readingId: reading.id })).toMatchObject({ status: "uploaded", fileId: photo!.id });
    expect(await rows(sql`select 1 from kernel.exception where dedupe_key = ${`reading-photo:${reading.id}`}`)).toEqual([]);
    return reading.id;
  };

  it("on the immediate final bill", async () => {
    const a = await account();
    const job = await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: { dial: 140 } });
    await evidence(a.accountId, job.id);
    await replayAll();
    await evidence(a.accountId, job.id);
  });

  it("on a reading waiting for review", async () => {
    await setFinal({ timing: "review", turnOffFeeChargeItemCode: "turn_off" });
    const a = await account();
    const job = await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: { dial: 140 } });
    await evidence(a.accountId, job.id);
  });

  it("on the reading of a dial the office corrects when it issues the pending bill", async () => {
    const a = await account();
    const job = await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: { dial: 90 } });
    const refused = await evidence(a.accountId, job.id);
    const [item] = await env.admin.billing.finalBills.list({ status: "pending", accountId: a.accountId });
    await env.admin.billing.finalBills.issue({ id: item!.id, dial: 140 });
    expect(await evidence(a.accountId, job.id)).not.toBe(refused);
  });
});

describe("field reconnection with Billing licensed", () => {
  it("in the same month it supersedes the pending final bill and posts the turn-off fee once", async () => {
    await setFinal({ timing: "review", turnOffFeeChargeItemCode: "turn_off" });
    const a = await account();
    await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: { dial: 140 } });
    const [item] = await env.admin.billing.finalBills.list({ status: "pending", accountId: a.accountId });
    await complete("reconnection", a.servicePointId, { dialFound: { dial: 140 } });
    expect(await serviceStatus(a.accountId)).toBe("CONNECTED");
    expect((await env.admin.billing.finalBills.get({ id: item!.id })).status).toBe("superseded");
    expect(await finalDocs(a.accountId)).toBe(0);
    const fees = await rows<{ total: string }>(sql`select total::text from billing.document where account_id = ${a.accountId} and idempotency_key = ${`turnoff-fee:${item!.disconnectionEventId}`}`);
    expect(fees).toEqual([{ total: "50000" }]);
    expect(await cases(a.accountId)).toBe(0);
    await replayAll();
    expect(await rows(sql`select 1 from billing.document where account_id = ${a.accountId} and idempotency_key = ${`turnoff-fee:${item!.disconnectionEventId}`}`)).toHaveLength(1);
    expect(await commands(a.accountId, "reconnect_service")).toBe(1);
    expect((await openExceptions("FINAL_BILL_PENDING")).map((e) => e.dedupe_key)).not.toContain(`final_pending:${item!.id}`);
  });

  it("after an issued final bill, a moved dial reconnects and opens the illegal-consumption case once", async () => {
    const a = await account();
    await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: { dial: 140 } });
    expect(await finalDocs(a.accountId)).toBe(1);
    await complete("reconnection", a.servicePointId, { dialFound: { dial: 155 } });
    expect(await serviceStatus(a.accountId)).toBe("CONNECTED");
    expect(await cases(a.accountId)).toBe(1);
    await replayAll();
    expect(await cases(a.accountId)).toBe(1);
    expect(await commands(a.accountId, "reconnect_service")).toBe(1);
  });

  it("the same dial opens no case, and a missing dial still reconnects", async () => {
    const a = await account();
    await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: { dial: 140 } });
    await complete("reconnection", a.servicePointId, { reading: 140 });
    expect(await serviceStatus(a.accountId)).toBe("CONNECTED");
    expect(await cases(a.accountId)).toBe(0);
    const b = await account();
    await complete("disconnection", b.servicePointId, { method: "valve_closed", finalReading: { dial: 140 } });
    await complete("reconnection", b.servicePointId, {});
    expect(await serviceStatus(b.accountId)).toBe("CONNECTED");
  });
});

describe("Billing not licensed", () => {
  it("Accounts applies the status alone, as in N5, with no bill and no queue", async () => {
    const a = await account();
    await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "work-orders"]);
    await complete("disconnection", a.servicePointId, { method: "valve_closed", finalReading: { dial: 140 } });
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
    expect(await commands(a.accountId, "disconnect_service")).toBe(1);
    expect(await finalDocs(a.accountId)).toBe(0);
    expect(await pendingRows(a.accountId)).toBe(0);
    await complete("reconnection", a.servicePointId, { dialFound: 140 });
    expect(await serviceStatus(a.accountId)).toBe("CONNECTED");
    expect(await openExceptions("SERVICE_JOB_NOT_APPLIED")).toEqual([]);
  });
});
