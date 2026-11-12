import { withTenant } from "@flowless/db";
import { addDays, todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { systemEnv } from "./kernel/action-env";
import { setEntitlements } from "./kernel/entitlement-store";
import { drainOutbox } from "./kernel/events";
import { postPayment } from "./modules/billing";
import { rulesSchema } from "./modules/collections";
import { setupCollectionsEnv, type CollectionsEnv } from "./modules/collections/test/test-support";
import { claimPayment } from "./modules/payments";
import { checkMeterConsistency, sweepMeterConsistency } from "./modules/inventory";
import { addMember } from "./test-support";
import { consumers } from "./wiring";

/*
 * Phase 10 acceptance (docs/build-plan.md -> Phase 10 "Done when"), through events, across Collections, Work Orders,
 * Accounts, Inventory and Metering. What other files already prove is referenced, not repeated:
 *
 *  Done when (1) disconnection, meter install and meter change end to end
 *    this file (a): one account through install -> list -> disconnect (meter off) -> reconnect -> install -> change
 *    disconnection-flow.test.ts: holds, replay, office path, reconnection fee; meter-flow.test.ts: failures, Inventory/Work Orders off
 *  Done when (2) the nightly check raises exceptions
 *    this file (b): a disconnection that leaves its meter, then every mismatch kind through the worker sweep, self-resolving
 *    meter-flow.test.ts: the pure rules table and the kinds through checkMeterConsistency
 *  Done when (3) a commitment in good standing never appears in a disconnection list
 *    this file (c): with a dispute, a pending claim and a reading disagreement as well, in the list, the raise and the export
 *    modules/collections/test/collections.test.ts: each reason alone, paging
 */

let env: CollectionsEnv;
let tech: Awaited<ReturnType<typeof addMember>>;
const today = todayIn("Africa/Nairobi");
const ALL = ["accounts", "tariffs", "billing", "collections", "work-orders", "inventory", "metering", "payments"] as const;
const col = () => env.admin.collections;
const inv = () => env.admin.inventory;
const drain = () => drainOutbox(env.t.app, consumers);
const technician = () => env.as(tech);
const rows = <T = Record<string, any>>(q: ReturnType<typeof sql>) => env.rows<T>(q); // eslint-disable-line @typescript-eslint/no-explicit-any
const uniq = (p: string) => `${p}-${randomUUID().slice(0, 6)}`.toUpperCase();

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
  await setEntitlements(env.t.app, env.orgA, [...ALL]);
  await setSetting("collections.rules", rulesSchema.parse({ enabled: true, stages: STAGES }));
});

async function setSetting(key: string, value: unknown) {
  const current = (await env.admin.config.list()).find((s) => s.key === key)!;
  await env.admin.config.set({ key, value, expectedVersion: current.version });
}
const open = async (type: string) => rows(sql`select dedupe_key, title from kernel.exception where organization_id = ${env.orgA} and type = ${type} and status <> 'resolved' order by dedupe_key`);
const serviceStatus = async (accountId: string) => (await rows<{ service_status: string }>(sql`select service_status from accounts.account where id = ${accountId}`))[0]!.service_status;
const runCheck = () => withTenant(env.t.app, env.orgA, (tx) => checkMeterConsistency(systemEnv(tx, env.orgA)));
const servicePointOf = async (accountId: string) => (await rows<{ id: string }>(sql`select id from accounts.service_point where account_id = ${accountId}`))[0]!.id;

/** An account 50 days overdue, with its open disconnection_list task and bill. */
async function overdue() {
  const a = await env.account();
  const doc = await env.bill(a.id);
  await env.t.admin.execute(sql`update billing.document set issued_on = ${addDays(today, -60)}::date, due_on = ${addDays(today, -50)}::date where id = ${doc.id}`);
  await col().runs.evaluate({ asOf: today });
  const task = (await col().tasks.list({ accountId: a.id, limit: 50, offset: 0 })).find((t) => t.action === "disconnection_list")!;
  expect(task).toBeDefined();
  return { a, doc, task, servicePointId: await servicePointOf(a.id) };
}

async function stockroom() {
  const item = await inv().items.create({ code: uniq("MTR"), name: "DN15 meter", kind: "fitting", tracking: "serial", unit: "each", meterModel: true });
  const store = await inv().stores.create({ code: uniq("ST"), name: "Main store" });
  return { itemId: item.id, storeId: store.id };
}
/** A meter known to both registers: Metering's (in stock) and Inventory's (in the store). */
async function bothRegisters(room: { itemId: string; storeId: string }) {
  const serial = uniq("SN");
  const m = (await env.admin.metering.meters.register({ serial, dialDigits: 5 })).meter;
  await inv().serials.register({ itemId: room.itemId, storeId: room.storeId, units: [{ id: randomUUID(), serial, unitCost: 4_500n }] });
  return { serial, meterId: m.id };
}
const photo = (workOrderId: string) =>
  env.t.admin.execute(
    sql`insert into kernel.file (id, organization_id, subject_kind, subject_id, file_name, storage_key, mime_type, size_bytes, status, uploaded_by_user_id) values (${randomUUID()}, ${env.orgA}, 'work_order', ${workOrderId}, 'p.jpg', ${`${env.orgA}/${randomUUID()}`}, 'image/jpeg', 1000, 'uploaded', ${tech.userId})`,
  );
async function complete(workOrderId: string, capture: Record<string, unknown>, evidence = false) {
  if (evidence) await photo(workOrderId);
  const done = await technician().workOrders.transition({ eventId: randomUUID(), workOrderId, action: { type: "complete", outcome: "done", capture }, position: { latitude: -1.2, longitude: 36.9 } });
  expect(done.outcome).toBe("applied");
  await drain();
}
const meterJob = (kind: "meter_installation" | "meter_change", servicePointId: string) => env.admin.workOrders.create({ kind, title: uniq("Job"), assetId: servicePointId, assigneeId: tech.userId });
const installs = async (servicePointId: string) => (await env.admin.metering.installations.list({ servicePointId })).filter((i) => i.removedAt === null);
const hourAgo = () => new Date(Date.now() - 3_600_000);

describe("(a) disconnection, meter install and meter change end to end", () => {
  it("takes one account from a meter installation through disconnection (meter off) and reconnection to a meter change, the check quiet throughout", async () => {
    const room = await stockroom();
    await setSetting("inventory.consistency", { enabled: true, disconnectionRemovesMeter: true, connectedWithoutMeter: "after_removal", disconnectionStoreId: room.storeId });
    const { a, task, servicePointId } = await overdue();

    // Install: the job, the technician's completion, Metering's register, Inventory's custody trail.
    const first = await bothRegisters(room);
    await complete((await meterJob("meter_installation", servicePointId)).id, { serial: first.serial, initialReading: 100 });
    expect((await installs(servicePointId)).map((i) => i.meterId)).toEqual([first.meterId]);
    expect((await inv().serials.get({ serial: first.serial })).status).toBe("installed");
    await runCheck();
    expect(await open("METER_CONSISTENCY")).toEqual([]);

    // Collections: the account is on the list, a job is raised from it, the technician disconnects.
    expect((await col().disconnection.list({})).eligible.map((e) => e.accountId)).toContain(a.id);
    const [raised] = await col().disconnection.raiseJobs({ taskIds: [task.id], assigneeId: tech.userId });
    expect(raised).toMatchObject({ status: "raised" });
    await complete(raised!.workOrderId!, { method: "valve_closed", finalReading: 120 }, true);

    // Accounts disconnected it; Inventory took the meter off into the store; Metering's installation closed.
    expect(await serviceStatus(a.id)).toBe("DISCONNECTED");
    expect((await col().tasks.get({ id: task.id })).events.at(-1)).toMatchObject({ kind: "completed", outcome: "disconnected" });
    const off = await inv().serials.get({ serial: first.serial });
    expect(off.status).toBe("removed");
    expect(off.trail.at(-1)).toMatchObject({ kind: "remove", reference: servicePointId });
    expect(await installs(servicePointId)).toEqual([]);
    await runCheck();
    expect(await open("METER_CONSISTENCY")).toEqual([]);

    // Payment, reconnection by the field, then a new meter and a meter change.
    const owed = (await env.admin.billing.balance({ accountId: a.id })).balance;
    await withTenant(env.t.app, env.orgA, (tx) => postPayment(tx, env.orgA, { accountId: a.id, amount: owed, currency: "KES", paymentEventId: randomUUID(), receivedOn: today, reference: uniq("PAY") }));
    const back = await col().reconnection.raise({ accountId: a.id, assigneeId: tech.userId });
    await complete(back.workOrderId!, { reading: 120 }, true);
    expect(await serviceStatus(a.id)).toBe("CONNECTED");

    const second = await bothRegisters(room);
    await complete((await meterJob("meter_installation", servicePointId)).id, { serial: second.serial, initialReading: 0 });
    const third = await bothRegisters(room);
    await complete((await meterJob("meter_change", servicePointId)).id, { oldSerial: second.serial, newSerial: third.serial, finalReading: 30, initialReading: 0, reason: "Stuck dial", oldMeter: "faulty" });
    expect((await inv().serials.get({ serial: second.serial })).status).toBe("retired");
    expect((await inv().serials.get({ serial: third.serial })).status).toBe("installed");
    expect((await installs(servicePointId)).map((i) => i.meterId)).toEqual([third.meterId]);

    await runCheck();
    expect(await open("METER_CONSISTENCY")).toEqual([]);
    expect(await open("METER_JOB_NOT_APPLIED")).toEqual([]);
    expect(await open("DISCONNECTION_NOT_EXECUTED")).toEqual([]);
    expect(await open("SERVICE_JOB_NOT_APPLIED")).toEqual([]);
  });
});

describe("(b) the nightly check across status, connection and meter location", () => {
  const keysOf = async () => (await open("METER_CONSISTENCY")).map((e) => e.dedupe_key as string);

  it("raises an exception for each kind of mismatch through the worker sweep, and each resolves itself once fixed", async () => {
    const room = await stockroom();
    // A field disconnection that leaves the meter on (removal not asked for) is not a mismatch.
    await setSetting("inventory.consistency", { enabled: true, disconnectionRemovesMeter: false, connectedWithoutMeter: "always" });
    const { a, task, servicePointId } = await overdue();
    const kept = await bothRegisters(room);
    await complete((await meterJob("meter_installation", servicePointId)).id, { serial: kept.serial, initialReading: 10 });
    const [raised] = await col().disconnection.raiseJobs({ taskIds: [task.id], assigneeId: tech.userId });
    await complete(raised!.workOrderId!, { method: "valve_closed", finalReading: 20 }, true);
    expect(await serviceStatus(a.id)).toBe("DISCONNECTED");
    await sweepMeterConsistency(env.t.app);
    expect((await keysOf()).filter((k) => k.includes(servicePointId))).toEqual([]);

    // Status vs meter: the organization now wants meters off disconnected services.
    await setSetting("inventory.consistency", { enabled: true, disconnectionRemovesMeter: true, connectedWithoutMeter: "always" });
    await sweepMeterConsistency(env.t.app);
    expect(await keysOf()).toContain(`meter_consistency:disconnected_meter_installed:${servicePointId}`);

    // Connection vs meter: connected, no meter at all.
    const bare = await env.account();
    const bareSp = await servicePointOf(bare.id);
    // Meter location: Metering installed + Inventory in store; Inventory installed + Metering none; two different serials.
    const split = await env.account();
    const splitSp = await servicePointOf(split.id);
    const m = await bothRegisters(room);
    await env.admin.metering.installations.install({ meterId: m.meterId, servicePointId: splitSp, installedAt: hourAgo(), initialReading: { value: 1 } });
    const ghost = await env.account();
    const ghostSp = await servicePointOf(ghost.id);
    const g = await bothRegisters(room);
    await inv().serials.issue({ id: randomUUID(), serial: g.serial, holder: { kind: "user", id: tech.userId } });
    await inv().serials.install({ id: randomUUID(), serial: g.serial, servicePointId: ghostSp });
    const clash = await env.account();
    const clashSp = await servicePointOf(clash.id);
    const c1 = await bothRegisters(room);
    const c2 = await bothRegisters(room);
    await env.admin.metering.installations.install({ meterId: c1.meterId, servicePointId: clashSp, installedAt: hourAgo(), initialReading: { value: 1 } });
    await inv().serials.issue({ id: randomUUID(), serial: c2.serial, holder: { kind: "user", id: tech.userId } });
    await inv().serials.install({ id: randomUUID(), serial: c2.serial, servicePointId: clashSp });

    await sweepMeterConsistency(env.t.app);
    const keys = await keysOf();
    expect(keys).toEqual(
      expect.arrayContaining([
        `meter_consistency:connected_no_meter:${bareSp}`,
        `meter_consistency:custody_mismatch:${splitSp}`,
        `meter_consistency:custody_mismatch:${ghostSp}`,
        `meter_consistency:custody_mismatch:${clashSp}`,
        `meter_consistency:disconnected_meter_installed:${servicePointId}`,
      ]),
    );
    expect((await open("METER_CONSISTENCY")).every((e) => String(e.title).length > 0)).toBe(true);

    // Fix each; the next sweep resolves them without anyone closing the exception.
    await inv().serials.issue({ id: randomUUID(), serial: m.serial, holder: { kind: "user", id: tech.userId } });
    await inv().serials.install({ id: randomUUID(), serial: m.serial, servicePointId: splitSp });
    await env.admin.metering.installations.install({ meterId: g.meterId, servicePointId: ghostSp, installedAt: hourAgo(), initialReading: { value: 1 } });
    await env.admin.metering.installations.remove({ meterId: c1.meterId, removedAt: new Date(Date.now() - 60_000), to: "in_stock", reason: "Wrong meter recorded" });
    await env.admin.metering.installations.install({ meterId: c2.meterId, servicePointId: clashSp, installedAt: new Date(Date.now() - 30_000), initialReading: { value: 1 } });
    await env.admin.metering.installations.remove({ meterId: kept.meterId, removedAt: new Date(), to: "in_stock", reason: "Disconnected" });
    await inv().serials.remove({ id: randomUUID(), serial: kept.serial, servicePointId, to: { storeId: room.storeId } });
    const b = await bothRegisters(room);
    await env.admin.metering.installations.install({ meterId: b.meterId, servicePointId: bareSp, installedAt: hourAgo(), initialReading: { value: 1 } });
    await inv().serials.issue({ id: randomUUID(), serial: b.serial, holder: { kind: "user", id: tech.userId } });
    await inv().serials.install({ id: randomUUID(), serial: b.serial, servicePointId: bareSp });
    await sweepMeterConsistency(env.t.app);
    expect(await keysOf()).toEqual([]);
  });
});

describe("(c) a commitment in good standing never appears in a disconnection list", () => {
  const onList = async (accountId: string) => {
    const list = await col().disconnection.list({});
    return { eligible: list.eligible.some((e) => e.accountId === accountId), reasons: list.excluded.find((e) => e.accountId === accountId)?.reasons.map((r) => r.reason).sort() ?? [] };
  };

  it("stays off the list, the raise and the daily run alone and together with a dispute, a pending claim and a reading disagreement", async () => {
    const control = await overdue(); // no exclusion: the list does show an account like it
    const x = await overdue();
    await col().commitments.create({ id: randomUUID(), accountId: x.a.id, kind: "single_promise", total: 5_000n, installments: [{ dueOn: addDays(today, 20), amount: 5_000n }] });
    expect(await onList(control.a.id)).toMatchObject({ eligible: true });
    expect(await onList(x.a.id)).toEqual({ eligible: false, reasons: ["commitment_in_good_standing"] });

    // + an open dispute, + a pending payment claim, + an open reading disagreement.
    const dispute = await col().disputes.open({ id: randomUUID(), accountId: x.a.id, billDocumentId: x.doc.id, summary: "The bill is far too high" });
    await withTenant(env.t.app, env.orgA, (tx) => claimPayment(systemEnv(tx, env.orgA), { transactionCode: `QZ${randomUUID().slice(0, 8).toUpperCase()}`, accountNumber: x.a.number }));
    const reference = `RD-${randomUUID().slice(0, 6).toUpperCase()}`;
    await env.t.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`insert into metering.reading_disagreement (organization_id, reference, customer_reading_id, staff_reading_id, meter_id, account_id, reason, origin, priority, evidence)
        values (${env.orgA}, ${reference}, ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${x.a.id}, 'lower', 'detected', 'normal', '{}'::jsonb)`);
    });
    expect(await onList(x.a.id)).toEqual({ eligible: false, reasons: ["commitment_in_good_standing", "open_dispute", "open_reading_disagreement", "pending_payment_claim"] });

    // Raising a job and the daily run honour it; the export lists the control among the eligible but not this account.
    expect(await col().disconnection.raiseJobs({ taskIds: [x.task.id] })).toMatchObject([{ status: "excluded" }]);
    await col().runs.evaluate({ asOf: today });
    expect(await onList(x.a.id)).toMatchObject({ eligible: false });
    expect(await rows(sql`select 1 from collections.service_request where account_id = ${x.a.id}`)).toEqual([]);
    const csv = JSON.stringify(await col().disconnection.export({}));
    expect(csv).toContain(control.a.number);

    // Cancel the dispute: the commitment (and the rest) still keep it off.
    await col().disputes.cancel({ id: dispute.id, note: "Raised in error" });
    const after = await onList(x.a.id);
    expect(after.eligible).toBe(false);
    expect(after.reasons).toContain("commitment_in_good_standing");
    expect(after.reasons).not.toContain("open_dispute");
  });
});
