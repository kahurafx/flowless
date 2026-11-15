import { withTenant } from "@flowless/db";
import { addDays, todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { systemEnv } from "./kernel/action-env";
import { setEntitlements } from "./kernel/entitlement-store";
import { drainOutbox, replayEvents } from "./kernel/events";
import { postPayment } from "./modules/billing";
import { checkMeterConsistency } from "./modules/inventory";
import { rulesSchema, rulesSetting } from "./modules/collections";
import { expectCode, setupCollectionsEnv, type CollectionsEnv } from "./modules/collections/test/test-support";
import { addMember } from "./test-support";
import { consumers } from "./wiring";

/*
 * Phase 10 N5 (D-03, W-01, W-03, I-03): the disconnection and reconnection flow across Collections, Work Orders,
 * Accounts and Inventory, and the office path with Work Orders unlicensed.
 */

let env: CollectionsEnv;
let tech: Awaited<ReturnType<typeof addMember>>;
const today = todayIn("Africa/Nairobi");
const BASE = ["accounts", "tariffs", "billing", "collections"] as const;
const WITH_WO = [...BASE, "work-orders"] as const;
const col = () => env.admin.collections;
const drain = () => drainOutbox(env.t.app, consumers);
const technician = () => env.as(tech);

const STAGES = [
  { key: "reminder", name: "reminder", action: "reminder", minDaysOverdue: 7 },
  { key: "disconnection", name: "disconnection", action: "disconnection_list", minDaysOverdue: 45 },
];

beforeAll(async () => {
  env = await setupCollectionsEnv();
  tech = await addMember(env.t, env.orgA, "technician");
});
afterAll(() => env?.t.stop());
beforeEach(async () => {
  await setEntitlements(env.t.app, env.orgA, [...WITH_WO]);
  await setSetting("collections.rules", rulesSchema.parse({ enabled: true, stages: STAGES }));
  void rulesSetting;
});

async function setSetting(key: string, value: unknown) {
  const current = (await env.admin.config.list()).find((s) => s.key === key)!;
  await env.admin.config.set({ key, value, expectedVersion: current.version });
}
const rows = <T = Record<string, any>>(q: ReturnType<typeof sql>) => env.rows<T>(q); // eslint-disable-line @typescript-eslint/no-explicit-any

/** An account 50 days overdue with an open disconnection_list task. */
async function overdue() {
  const a = await env.account();
  const doc = await env.bill(a.id);
  // Back-date the bill (admin role; the app role cannot) so it is 50 days overdue today, as the checks at raise and completion read today.
  await env.t.admin.execute(sql`update billing.document set issued_on = ${addDays(today, -60)}::date, due_on = ${addDays(today, -50)}::date where id = ${doc.id}`);
  await col().runs.evaluate({ asOf: today });
  const task = (await col().tasks.list({ accountId: a.id, limit: 50, offset: 0 })).find((t) => t.action === "disconnection_list")!;
  expect(task).toBeDefined();
  const [sp] = await rows<{ id: string }>(sql`select id from accounts.service_point where account_id = ${a.id}`);
  return { a, task, servicePointId: sp!.id };
}
const serviceStatus = async (accountId: string) => (await rows<{ service_status: string }>(sql`select service_status from accounts.account where id = ${accountId}`))[0]!.service_status;
const open = async (type: string) => rows(sql`select dedupe_key, title from kernel.exception where organization_id = ${env.orgA} and type = ${type} and status <> 'resolved'`);
const requestsOf = (accountId: string, kind?: "disconnection" | "reconnection") => col().requests.list({ accountId, ...(kind ? { kind } : {}), limit: 20 });

async function raise(taskId: string) {
  const [item] = await col().disconnection.raiseJobs({ taskIds: [taskId], assigneeId: tech.userId });
  return item!;
}
async function complete(workOrderId: string, kind: "disconnection" | "reconnection", outcome: "done" | "partial" | "no_fault" = "done") {
  await env.t.admin.execute(
    sql`insert into kernel.file (id, organization_id, subject_kind, subject_id, file_name, storage_key, mime_type, size_bytes, status, uploaded_by_user_id) values (${randomUUID()}, ${env.orgA}, 'work_order', ${workOrderId}, 'p.jpg', ${`${env.orgA}/${randomUUID()}`}, 'image/jpeg', 1000, 'uploaded', ${tech.userId})`,
  );
  const capture = kind === "disconnection" ? { method: "valve_closed", finalReading: 120 } : { reading: 120 };
  return technician().workOrders.transition({ eventId: randomUUID(), workOrderId, action: { type: "complete", outcome, capture }, position: { latitude: -1.2, longitude: 36.9 } });
}
const pay = (accountId: string, amount: bigint) =>
  withTenant(env.t.app, env.orgA, (tx) => postPayment(tx, env.orgA, { accountId, amount, currency: "KES", paymentEventId: randomUUID(), receivedOn: today, reference: `PAY-${randomUUID().slice(0, 6)}` }));
const balance = async (accountId: string) => (await env.admin.billing.balance({ accountId })).balance;

describe("disconnection through Work Orders (D-03)", () => {
  it("raises a job per list task once, the technician completes it, and Accounts and Collections follow", async () => {
    const { a, task, servicePointId } = await overdue();
    const first = await raise(task.id);
    expect(first).toMatchObject({ status: "raised" });
    // Idempotent: a second ask finds the same job.
    expect(await raise(task.id)).toMatchObject({ status: "already_raised", workOrderId: first.workOrderId });
    const job = await technician().workOrders.byId({ id: first.workOrderId! });
    expect(job).toMatchObject({ kind: "disconnection", assetId: servicePointId });
    expect((await requestsOf(a.id))[0]).toMatchObject({ kind: "disconnection", mode: "work_order", closedAt: null });
    expect(await serviceStatus(a.id)).toBe("CONNECTED");

    expect((await complete(first.workOrderId!, "disconnection")).outcome).toBe("applied");
    await drain();

    expect(await serviceStatus(a.id)).toBe("DISCONNECTED");
    const commands = await env.admin.accounts.commands.list({ accountId: a.id });
    expect(commands[0]).toMatchObject({ kind: "disconnect_service", reasonCode: "work_order_disconnection", actorUserId: tech.userId });
    expect((await requestsOf(a.id))[0]).toMatchObject({ result: "executed" });
    const done = await col().tasks.get({ id: task.id });
    expect(done).toMatchObject({ status: "done" });
    expect(done.events.at(-1)).toMatchObject({ kind: "completed", outcome: "disconnected" });
    expect(await open("DISCONNECTION_NOT_EXECUTED")).toEqual([]);
    expect(await open("SERVICE_JOB_NOT_APPLIED")).toEqual([]);

    // Replaying every consumer changes nothing and raises nothing.
    for (const c of consumers.filter((c) => c.name.startsWith("accounts.") || c.name.startsWith("collections."))) {
      await replayEvents(env.t.app, c, { organizationId: env.orgA });
    }
    expect(await env.admin.accounts.commands.list({ accountId: a.id })).toHaveLength(commands.length);
    expect(await open("DISCONNECTION_NOT_EXECUTED")).toEqual([]);
    expect(await open("SERVICE_JOB_NOT_APPLIED")).toEqual([]);
    expect(await serviceStatus(a.id)).toBe("DISCONNECTED");
  });

  it("re-checks exclusions when raising: a commitment in good standing keeps the account off", async () => {
    const { a, task } = await overdue();
    await col().commitments.create({ id: randomUUID(), accountId: a.id, kind: "single_promise", total: 5_000n, installments: [{ dueOn: addDays(today, 20), amount: 5_000n }] });
    const [item] = await col().disconnection.raiseJobs({ taskIds: [task.id] });
    expect(item).toMatchObject({ status: "excluded", reasons: [{ reason: "commitment_in_good_standing" }] });
    expect(await requestsOf(a.id)).toEqual([]);
  });

  it("holds the disconnection when a commitment arrived while the crew was out, and says so", async () => {
    const { a, task } = await overdue();
    const { workOrderId, workOrderCode } = await raise(task.id);
    await col().commitments.create({ id: randomUUID(), accountId: a.id, kind: "single_promise", total: 5_000n, installments: [{ dueOn: addDays(today, 20), amount: 5_000n }] });
    await complete(workOrderId!, "disconnection");
    await drain();
    expect(await serviceStatus(a.id)).toBe("CONNECTED");
    expect((await requestsOf(a.id))[0]).toMatchObject({ result: "held" });
    expect((await col().tasks.get({ id: task.id })).status).not.toBe("done");
    expect((await open("DISCONNECTION_NOT_EXECUTED")).map((e) => e.dedupe_key)).toContain(`disconnection_held:${workOrderId}`);
    expect(workOrderCode).toMatch(/^WO-/);
    // A fresh request is possible once the first is closed (the commitment is cancelled).
    await expectCode(col().disconnection.recordManual({ taskId: task.id, reason: "Office" }), "PRECONDITION_FAILED", /commitment/i);
  });

  it("holds the disconnection and clears the task when the arrears were paid in between", async () => {
    const { a, task } = await overdue();
    const { workOrderId } = await raise(task.id);
    await pay(a.id, await balance(a.id));
    await complete(workOrderId!, "disconnection");
    await drain();
    expect(await serviceStatus(a.id)).toBe("CONNECTED");
    expect((await requestsOf(a.id))[0]).toMatchObject({ result: "held" });
    const closed = await col().tasks.get({ id: task.id });
    expect(closed).toMatchObject({ status: "cancelled" });
    expect(closed.events.at(-1)).toMatchObject({ outcome: "cleared" });
  });

  it("does not disconnect when the crew could not (outcome other than done) and raises an exception for the office", async () => {
    const { a, task } = await overdue();
    const { workOrderId } = await raise(task.id);
    await complete(workOrderId!, "disconnection", "partial");
    await drain();
    expect(await serviceStatus(a.id)).toBe("CONNECTED");
    expect((await requestsOf(a.id))[0]).toMatchObject({ result: "not_executed" });
    expect((await col().tasks.get({ id: task.id })).status).toBe("open");
    expect((await open("DISCONNECTION_NOT_EXECUTED")).map((e) => e.dedupe_key)).toContain(`disconnection_not_executed:${workOrderId}`);
    // The account can be raised again.
    expect(await raise(task.id)).toMatchObject({ status: "raised" });
  });

  it("needs the permission and refuses tasks that are not on the disconnection list", async () => {
    const { task } = await overdue();
    await expectCode(env.clerk().collections.disconnection.raiseJobs({ taskIds: [task.id] }), "FORBIDDEN");
    const reminder = (await col().tasks.list({ open: true, action: "reminder", limit: 5, offset: 0 }))[0];
    if (reminder) expect(await col().disconnection.raiseJobs({ taskIds: [reminder.id] })).toMatchObject([{ status: "not_on_list" }]);
  });
});

describe("reconnection (D-03)", () => {
  it("raises a reconnection only once the arrears are paid, and the technician's completion reconnects the account", async () => {
    const { a, task } = await overdue();
    const { workOrderId } = await raise(task.id);
    await complete(workOrderId!, "disconnection");
    await drain();
    expect(await serviceStatus(a.id)).toBe("DISCONNECTED");

    await expectCode(col().reconnection.raise({ accountId: a.id }), "PRECONDITION_FAILED", /arrears/);
    await pay(a.id, await balance(a.id));
    const raised = await col().reconnection.raise({ accountId: a.id, assigneeId: tech.userId });
    expect(raised.replayed).toBe(false);
    expect(await col().reconnection.raise({ accountId: a.id })).toMatchObject({ replayed: true, workOrderId: raised.workOrderId });

    await complete(raised.workOrderId!, "reconnection");
    await drain();
    expect(await serviceStatus(a.id)).toBe("CONNECTED");
    expect((await requestsOf(a.id, "reconnection"))[0]).toMatchObject({ result: "executed" });
    expect((await env.admin.accounts.commands.list({ accountId: a.id }))[0]).toMatchObject({ kind: "reconnect_service", reasonCode: "work_order_reconnection" });
  });

  it("raises an exception instead of silently skipping the fee when a reconnection fee is switched on", async () => {
    await setSetting("collections.reconnection", { fee: { enabled: true, chargeItemCode: "RECONNECT" } });
    const { a, task } = await overdue();
    await complete((await raise(task.id)).workOrderId!, "disconnection");
    await drain();
    await pay(a.id, await balance(a.id));
    const raised = await col().reconnection.raise({ accountId: a.id, assigneeId: tech.userId });
    await complete(raised.workOrderId!, "reconnection");
    await drain();
    expect((await open("DISCONNECTION_NOT_EXECUTED")).some((e) => String(e.dedupe_key).startsWith("reconnection_fee:"))).toBe(true);
    await setSetting("collections.reconnection", { fee: { enabled: false, chargeItemCode: null } });
  });

  it("charges the reconnection fee through Billing's one-off charge once, and an unknown charge item stays a visible exception (N6)", async () => {
    await env.admin.tariffs.chargeItems.create({ code: "reconn_fee", name: "Reconnection fee", type: "fee", amount: 50_000n });
    await setSetting("collections.reconnection", { fee: { enabled: true, chargeItemCode: "reconn_fee", invoiceTypeCode: "water_bill" } });
    const { a, task } = await overdue();
    await complete((await raise(task.id)).workOrderId!, "disconnection");
    await drain();
    await pay(a.id, await balance(a.id));
    const raised = await col().reconnection.raise({ accountId: a.id, assigneeId: tech.userId });
    await complete(raised.workOrderId!, "reconnection");
    await drain();
    expect(await serviceStatus(a.id)).toBe("CONNECTED");
    const request = (await requestsOf(a.id, "reconnection"))[0]!;
    expect(await balance(a.id)).toBe(50_000n);
    const [fee] = await rows<{ idempotency_key: string; total: string }>(sql`select idempotency_key, total from billing.document where account_id = ${a.id} and idempotency_key = ${`reconnection_fee:${request.id}`}`);
    expect(fee).toBeDefined();
    expect((await open("DISCONNECTION_NOT_EXECUTED")).some((e) => e.dedupe_key === `reconnection_fee:${request.id}`)).toBe(false);
    // Replaying the completion charges nothing more.
    for (const c of consumers.filter((c) => c.name.startsWith("accounts.") || c.name.startsWith("collections."))) await replayEvents(env.t.app, c, { organizationId: env.orgA });
    expect(await balance(a.id)).toBe(50_000n);

    await setSetting("collections.reconnection", { fee: { enabled: true, chargeItemCode: "no_such_item", invoiceTypeCode: "water_bill" } });
    const second = await overdue();
    await complete((await raise(second.task.id)).workOrderId!, "disconnection");
    await drain();
    await pay(second.a.id, await balance(second.a.id));
    const again = await col().reconnection.raise({ accountId: second.a.id, assigneeId: tech.userId });
    await complete(again.workOrderId!, "reconnection");
    await drain();
    const req2 = (await requestsOf(second.a.id, "reconnection"))[0]!;
    expect((await open("DISCONNECTION_NOT_EXECUTED")).some((e) => e.dedupe_key === `reconnection_fee:${req2.id}`)).toBe(true);
    expect(await balance(second.a.id)).toBe(0n);
    await setSetting("collections.reconnection", { fee: { enabled: false, chargeItemCode: null, invoiceTypeCode: null } });
  });
});

describe("a cancelled job and an open dispute (D-03, D-04)", () => {
  it("frees the account's request when its disconnection job is cancelled, so a new one can be raised", async () => {
    const { a, task } = await overdue();
    const first = await raise(task.id);
    expect(first.status).toBe("raised");
    await env.admin.workOrders.cancel({ id: first.workOrderId! });
    await drain();
    expect((await requestsOf(a.id))[0]).toMatchObject({ result: "cancelled" });
    const second = await raise(task.id);
    expect(second).toMatchObject({ status: "raised" });
    expect(second.workOrderId).not.toBe(first.workOrderId);
  });

  it("keeps an account with an open dispute off the list when raising, and holds a disconnection when the dispute opened while the crew was out", async () => {
    const held = await overdue();
    const { workOrderId } = await raise(held.task.id);
    const dispute = await col().disputes.open({ accountId: held.a.id, summary: "Customer disputes the bill on site" });
    await complete(workOrderId!, "disconnection");
    await drain();
    expect(await serviceStatus(held.a.id)).toBe("CONNECTED");
    expect((await requestsOf(held.a.id))[0]).toMatchObject({ result: "held" });
    expect((await open("DISCONNECTION_NOT_EXECUTED")).map((e) => e.dedupe_key)).toContain(`disconnection_held:${workOrderId}`);
    expect((await col().tasks.get({ id: held.task.id })).status).not.toBe("done");

    // With the dispute open the task is also excluded at raise time, and shows its reason on the list.
    const other = await overdue();
    const open2 = await col().disputes.open({ accountId: other.a.id, summary: "Disputed" });
    expect(await col().disconnection.raiseJobs({ taskIds: [other.task.id] })).toMatchObject([{ status: "excluded", reasons: [{ reason: "open_dispute" }] }]);
    const list = await col().disconnection.list({});
    expect(list.excluded.find((e) => e.accountId === other.a.id)?.reasons.map((r) => r.reason)).toContain("open_dispute");
    expect(list.eligible.some((e) => e.accountId === other.a.id)).toBe(false);

    // Closing the disputes frees the accounts again.
    await col().disputes.decide({ id: dispute.id, outcome: "rejected", note: "No grounds" });
    await col().disputes.cancel({ id: open2.id, note: "Withdrawn" });
    expect(await col().disconnection.raiseJobs({ taskIds: [other.task.id] })).toMatchObject([{ status: "raised" }]);
  });
});

describe("the office path with Work Orders unlicensed (D-03)", () => {
  beforeEach(async () => {
    await setEntitlements(env.t.app, env.orgA, [...BASE]);
  });

  it("cannot raise jobs, but the office confirms a disconnection with a reason, and reconnects after payment", async () => {
    const { a, task } = await overdue();
    await expectCode(col().disconnection.raiseJobs({ taskIds: [task.id] }), "PRECONDITION_FAILED", /Work Orders/);
    await expectCode(env.clerk().collections.disconnection.recordManual({ taskId: task.id, reason: "Office" }), "FORBIDDEN");

    const result = await col().disconnection.recordManual({ taskId: task.id, reason: "Visited by the collector; valve closed" });
    expect(await serviceStatus(a.id)).toBe("DISCONNECTED");
    expect(result.finalBill).toBe("pending");
    expect((await requestsOf(a.id))[0]).toMatchObject({ mode: "office", result: "executed", reason: "Visited by the collector; valve closed" });
    expect((await col().tasks.get({ id: task.id })).events.at(-1)).toMatchObject({ outcome: "disconnected" });
    // The same task cannot be disconnected twice.
    await expectCode(col().disconnection.recordManual({ taskId: task.id, reason: "Again" }), "PRECONDITION_FAILED");

    await expectCode(col().reconnection.recordManual({ accountId: a.id, reason: "Paid" }), "PRECONDITION_FAILED", /arrears/);
    await pay(a.id, await balance(a.id));
    const back = await col().reconnection.recordManual({ accountId: a.id, reason: "Paid in full at the office" });
    expect(back.account.serviceStatus).toBe("CONNECTED");
  });

  it("accepts the final dial (and the dial found) through Billing's final-bill interface (B-12)", async () => {
    const { a, task } = await overdue();
    const done = await col().disconnection.recordManual({ taskId: task.id, reason: "Closed at the valve", dial: 120 });
    expect(await serviceStatus(a.id)).toBe("DISCONNECTED");
    // This account has no tariff category, so Billing cannot price the final bill: it waits in the queue, the supply is cut either way.
    expect(done.finalBill).toBe("pending");
    expect(done.pendingFinalBillId).toBeTruthy();
    await pay(a.id, await balance(a.id));
    const back = await col().reconnection.recordManual({ accountId: a.id, reason: "Paid", dial: 120 });
    expect(back.movedBy).toBe(0);
    expect(await serviceStatus(a.id)).toBe("CONNECTED");
  });

  it("re-checks exclusions for the office as well, and exports the list for printing", async () => {
    const eligible = await overdue();
    const kept = await overdue();
    await col().commitments.create({ id: randomUUID(), accountId: kept.a.id, kind: "single_promise", total: 5_000n, installments: [{ dueOn: addDays(today, 20), amount: 5_000n }] });
    await expectCode(col().disconnection.recordManual({ taskId: kept.task.id, reason: "Office" }), "PRECONDITION_FAILED", /commitment/i);
    const exported = await col().disconnection.export();
    expect(exported.filename).toMatch(/^disconnection-list-\d{4}-\d{2}-\d{2}\.csv$/);
    const lines = exported.csv.split("\r\n");
    expect(lines[0]).toBe("Status,Account,Customer,Stage,Overdue,Days overdue,Oldest due,Reasons");
    expect(lines.some((l) => l.startsWith("eligible,") && l.includes(eligible.a.number))).toBe(true);
    expect(lines.some((l) => l.startsWith("excluded,") && l.includes(kept.a.number) && l.includes("Commitment in good standing"))).toBe(true);
  });
});

describe("the meter comes off at disconnection when the organization says so (I-03)", () => {
  it("removes the unit into the store and closes Metering's installation, leaving the nightly check clean", async () => {
    await setEntitlements(env.t.app, env.orgA, [...WITH_WO, "inventory", "metering"]);
    const { a, task, servicePointId } = await overdue();
    const serial = `DC-${randomUUID().slice(0, 6)}`.toUpperCase();
    const item = await env.admin.inventory.items.create({ code: `MTR-${randomUUID().slice(0, 4)}`, name: "Meter", kind: "fitting", tracking: "serial", unit: "each", meterModel: true });
    const store = await env.admin.inventory.stores.create({ code: `ST-${randomUUID().slice(0, 4)}`, name: "Store" });
    const meter = (await env.admin.metering.meters.register({ serial, dialDigits: 5 })).meter;
    await env.admin.inventory.serials.register({ itemId: item.id, storeId: store.id, units: [{ id: randomUUID(), serial, unitCost: 4_000n }] });
    await env.admin.metering.installations.install({ meterId: meter.id, servicePointId, installedAt: new Date(Date.now() - 3_600_000), initialReading: { value: 100 } });
    await env.admin.inventory.serials.issue({ id: randomUUID(), serial, holder: { kind: "user", id: tech.userId } });
    await env.admin.inventory.serials.install({ id: randomUUID(), serial, servicePointId });
    await setSetting("inventory.consistency", { enabled: true, disconnectionRemovesMeter: true, connectedWithoutMeter: "off", disconnectionStoreId: store.id });

    await complete((await raise(task.id)).workOrderId!, "disconnection");
    await drain();

    expect(await serviceStatus(a.id)).toBe("DISCONNECTED");
    const unit = await env.admin.inventory.serials.get({ serial });
    expect(unit.status).toBe("removed");
    expect(unit.trail.at(-1)).toMatchObject({ kind: "remove", reference: servicePointId });
    expect((await env.admin.metering.installations.list({ servicePointId })).filter((i) => i.removedAt === null)).toEqual([]);
    await withTenant(env.t.app, env.orgA, (tx) => checkMeterConsistency(systemEnv(tx, env.orgA)));
    expect((await open("METER_CONSISTENCY")).filter((e) => String(e.dedupe_key).includes(servicePointId))).toEqual([]);
    expect(await open("METER_JOB_NOT_APPLIED")).toEqual([]);
    // Replay: nothing moves twice.
    const replay = consumers.find((c) => c.name === "inventory.remove_meter_on_disconnection")!;
    await replayEvents(env.t.app, replay, { organizationId: env.orgA });
    expect((await env.admin.inventory.serials.get({ serial })).trail).toHaveLength(unit.trail.length);
    expect(await open("METER_JOB_NOT_APPLIED")).toEqual([]);
  });
});
