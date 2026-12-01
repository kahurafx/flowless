import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setEntitlements } from "./kernel/entitlement-store";
import { activationConfigSchema } from "@flowless/shared-types";
import { drainOutbox, replayEvents } from "./kernel/events";
import { jobReadingId } from "./modules/metering/job-readings";
import { consumers } from "./wiring";
import { expectCode, filePhoto, setupMeteringEnv, type MeteringEnv } from "./modules/metering/test/test-support";
import { checkMeterConsistency, consistencyFindings, sweepMeterConsistency } from "./modules/inventory";
import { systemEnv } from "./kernel/action-env";
import { withTenant } from "@flowless/db";

let env: MeteringEnv;
beforeAll(async () => {
  env = await setupMeteringEnv();
});
afterAll(() => env?.t.stop());

const FULL = ["accounts", "metering", "work-orders", "inventory"] as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const rows = (q: ReturnType<typeof sql>) => env.t.admin.execute<Row>(q);
const drain = () => drainOutbox(env.t.app, consumers);
const inv = () => env.admin.inventory;
let n = 0;
const uniq = (p: string) => `${p}-${++n}-${randomUUID().slice(0, 5)}`;

beforeEach(async () => {
  await setEntitlements(env.t.app, env.orgA, [...FULL]);
});

/** A store and a meter item, once per file. */
let shared: { itemId: string; storeId: string } | null = null;
async function stockroom() {
  if (shared) return shared;
  const item = await inv().items.create({ code: uniq("MTR"), name: "DN15 meter", kind: "fitting", tracking: "serial", unit: "each", meterModel: true });
  const store = await inv().stores.create({ code: uniq("ST"), name: "Main store" });
  return (shared = { itemId: item.id, storeId: store.id });
}

/** A meter known to both registers: Metering's (in stock) and Inventory's (in the store). */
async function bothRegisters(serial = uniq("SN")) {
  const room = await stockroom();
  const m = (await env.admin.metering.meters.register({ serial, dialDigits: 5 })).meter;
  await inv().serials.register({ itemId: room.itemId, storeId: room.storeId, units: [{ id: randomUUID(), serial, unitCost: 4_500n }] });
  return { serial: serial.toUpperCase(), meterId: m.id, ...room };
}

const complete = async (jobId: string, capture: Record<string, unknown>, asTech = env.technician()) =>
  asTech.workOrders.transition({ eventId: randomUUID(), workOrderId: jobId, action: { type: "complete", outcome: "done", capture }, position: { latitude: -1.2, longitude: 36.9 } });
const raise = (kind: string, servicePointId: string) =>
  env.admin.workOrders.create({ kind, title: `Job ${uniq("J")}`, assetId: servicePointId, assigneeId: env.members.technician.userId });
const serialOf = async (serial: string) => inv().serials.get({ serial });
const open = async (type: string) => rows(sql`select dedupe_key, title, status from kernel.exception where organization_id = ${env.orgA} and type = ${type} and status <> 'resolved' order by dedupe_key`);

describe("meter installation and change flow through events (W-01, W-03, I-02, C-06)", () => {
  it("offers the kinds with Work Orders, and a completed installation installs the meter, records custody and satisfies the gate", async () => {
    const kinds = (await env.admin.workOrders.kinds()).map((k) => k.key);
    expect(kinds).toEqual(expect.arrayContaining(["meter_installation", "meter_change"]));

    const sp = await env.newServicePoint();
    const meter = await bothRegisters();
    const job = await raise("meter_installation", sp.servicePointId);
    // Before the job: the gate has no answer from Inventory, the checklist decides.
    expect((await env.admin.accounts.activation.status({ accountId: sp.accountId })).gates.find((g) => g.key === "meter_installed")).toMatchObject({ state: "unmet", via: "checklist" });

    const done = await complete(job.id, { serial: meter.serial, initialReading: 12 });
    expect(done.outcome).toBe("applied");
    await drain();

    // Metering: installed with its initial reading.
    const installs = await env.admin.metering.installations.list({ servicePointId: sp.servicePointId });
    expect(installs).toHaveLength(1);
    expect(installs[0]).toMatchObject({ meterId: meter.meterId, removedAt: null });
    const [initial] = await env.admin.metering.readings.list({ meterId: meter.meterId });
    // M-04: the job's reading has no photo; nobody on the staff entered it through Metering, so an approver owns the item.
    expect((await open("READING_PHOTO_MISSING")).filter((e) => e.dedupe_key === `reading-photo:${initial!.id}`)).toHaveLength(1);
    const [owned] = await rows(sql`select owner_user_id from kernel.exception where dedupe_key = ${`reading-photo:${initial!.id}`}`);
    expect(owned!.owner_user_id).toBe(env.members.supervisor.userId);
    // Inventory: issued to the technician, then installed against the service point.
    const unit = await serialOf(meter.serial);
    expect(unit.status).toBe("installed");
    expect(unit.trail.map((e) => e.kind)).toEqual(["register", "issue", "install"]);
    expect(unit.trail[2]!.reference).toBe(sp.servicePointId);
    // Accounts: the gate is now met by Inventory's source.
    expect((await env.admin.accounts.activation.status({ accountId: sp.accountId })).gates.find((g) => g.key === "meter_installed")).toMatchObject({ state: "met", via: "source" });
    // Replaying the events changes nothing.
    await drain();
    expect((await serialOf(meter.serial)).trail).toHaveLength(3);
    expect(await open("METER_JOB_NOT_APPLIED")).toEqual([]);
  });

  it("puts a job's photos on the readings made from it: old meter first, new meter second (M-04)", async () => {
    const photo = (jobId: string, minutesAgo: number) => filePhoto(env.t, env.orgA, "work_order", jobId, env.members.technician.userId, { minutesAgo });
    const photoItems = async (ids: string[]) => (await open("READING_PHOTO_MISSING")).filter((e) => ids.some((id) => e.dedupe_key === `reading-photo:${id}`));
    const shown = (readingId: string) => env.supervisor().metering.readings.photo({ readingId });
    const sp = await env.newServicePoint();
    const first = await bothRegisters();
    const install = await raise("meter_installation", sp.servicePointId);
    const installPhoto = await photo(install.id, 5);
    await complete(install.id, { serial: first.serial, initialReading: 5 });
    await drain();
    const [initial] = await env.admin.metering.readings.list({ meterId: first.meterId });
    expect(initial!.photoFileId).toBe(installPhoto);
    expect(await shown(initial!.id)).toMatchObject({ status: "uploaded", fileId: installPhoto });

    const second = await bothRegisters();
    const change = await raise("meter_change", sp.servicePointId);
    const newPhoto = await photo(change.id, 2);
    const oldPhoto = await photo(change.id, 9);
    await complete(change.id, { oldSerial: first.serial, newSerial: second.serial, finalReading: 40, initialReading: 0, reason: "Stuck dial", oldMeter: "return", storeId: first.storeId });
    await drain();
    const final = (await env.admin.metering.readings.list({ meterId: first.meterId })).find((r) => r.purpose === "final")!;
    const [fresh] = await env.admin.metering.readings.list({ meterId: second.meterId });
    expect([final.photoFileId, fresh!.photoFileId]).toEqual([oldPhoto, newPhoto]);
    expect(await shown(final.id)).toMatchObject({ status: "uploaded", fileId: oldPhoto });
    expect(await shown(fresh!.id)).toMatchObject({ status: "uploaded", fileId: newPhoto });
    expect(await photoItems([initial!.id, final.id, fresh!.id])).toEqual([]);

    // One photo serves both readings of a change.
    const third = await bothRegisters();
    const again = await raise("meter_change", sp.servicePointId);
    const only = await photo(again.id, 1);
    await complete(again.id, { oldSerial: second.serial, newSerial: third.serial, finalReading: 9, initialReading: 0, reason: "Leaking", oldMeter: "faulty" });
    await drain();
    const [last] = await env.admin.metering.readings.list({ meterId: third.meterId });
    expect(last!.photoFileId).toBe(only);
    expect((await env.admin.metering.readings.list({ meterId: second.meterId })).find((r) => r.purpose === "final")!.photoFileId).toBe(only);

    // A replayed event, even after the job's photos changed, records nothing again.
    await photo(install.id, 60);
    for (const c of consumers.filter((c) => c.name.startsWith("metering."))) await replayEvents(env.t.app, c, { organizationId: env.orgA });
    expect((await env.admin.metering.readings.list({ meterId: first.meterId })).map((r) => r.photoFileId).sort()).toEqual([installPhoto, oldPhoto].sort());

    // Another job's photo is not evidence: not shown, and the reading is queued.
    const other = await env.newMeter();
    const elsewhere = await env.newServicePoint();
    const borrowed = await env.admin.metering.installations.install({ meterId: other.id, servicePointId: elsewhere.servicePointId, installedAt: new Date(), initialReading: { value: 1, photoFileId: installPhoto } });
    expect(await shown(borrowed.initialReading!.id)).toMatchObject({ status: "none" });
    expect(await photoItems([borrowed.initialReading!.id])).toHaveLength(1);
    // Nor is a job's photo on a reading of the same service point that was not made from that job.
    const typed = await env.admin.metering.readings.record({ meterId: third.meterId, value: 3, readAt: new Date(), source: "office", photoFileId: only });
    expect(await shown(typed.reading.id)).toMatchObject({ status: "none" });
    expect(await photoItems([typed.reading.id])).toHaveLength(1);
  });

  it("changes a meter: the old one comes off to the store (or is retired when faulty), the new one goes on", async () => {
    const sp = await env.newServicePoint();
    const first = await bothRegisters();
    await complete((await raise("meter_installation", sp.servicePointId)).id, { serial: first.serial, initialReading: 5 });
    await drain();

    const second = await bothRegisters();
    const job = await raise("meter_change", sp.servicePointId);
    await complete(job.id, { oldSerial: first.serial, newSerial: second.serial, finalReading: 40, initialReading: 0, reason: "Stuck dial", oldMeter: "return", storeId: first.storeId });
    await drain();

    const old = await serialOf(first.serial);
    expect(old.status).toBe("in_store");
    expect(old.trail.map((e) => e.kind)).toEqual(["register", "issue", "install", "remove", "return"]);
    expect((await serialOf(second.serial)).status).toBe("installed");
    const installs = await env.admin.metering.installations.list({ servicePointId: sp.servicePointId });
    expect(installs.filter((i) => i.removedAt === null).map((i) => i.meterId)).toEqual([second.meterId]);

    // A faulty old meter is retired.
    const third = await bothRegisters();
    const again = await raise("meter_change", sp.servicePointId);
    await complete(again.id, { oldSerial: second.serial, newSerial: third.serial, finalReading: 9, initialReading: 0, reason: "Leaking", oldMeter: "faulty" });
    await drain();
    expect((await serialOf(second.serial)).status).toBe("retired");
    expect((await serialOf(third.serial)).status).toBe("installed");
  });

  it("raises an exception for the office, not a failed event, when the job cannot be applied", async () => {
    const sp = await env.newServicePoint();
    const known = await bothRegisters();
    // A serial neither register knows.
    const job = await raise("meter_installation", sp.servicePointId);
    await complete(job.id, { serial: "NOT-A-METER", initialReading: 1 });
    await drain();
    const opened = await open("METER_JOB_NOT_APPLIED");
    expect(opened.map((e) => e.dedupe_key)).toEqual(expect.arrayContaining([`meter_job:${job.id}`, `inventory_job:${job.id}`]));
    expect((await env.admin.metering.installations.list({ servicePointId: sp.servicePointId }))).toHaveLength(0);
    expect((await serialOf(known.serial)).status).toBe("in_store");
  });

  it("does not let a client's reading borrow a job's id for another service point's photo", async () => {
    const mine = await env.newServicePoint();
    const job = await raise("meter_installation", mine.servicePointId);
    const file = await filePhoto(env.t, env.orgA, "work_order", job.id, env.members.technician.userId);
    const target = await env.installedMeter(100);
    const squatted = await env.admin.metering.readings.record({ id: jobReadingId(job.id, "initial"), meterId: target.meter.id, value: 120, readAt: new Date(), source: "office", photoFileId: file });
    expect(await env.supervisor().metering.readings.photo({ readingId: squatted.reading.id })).toMatchObject({ status: "none" });
    expect((await open("READING_PHOTO_MISSING")).map((e) => e.dedupe_key)).toContain(`reading-photo:${squatted.reading.id}`);
  });

  it("does not accept a person's reading under the job's own id on the job's service point", async () => {
    const sp = await env.newServicePoint();
    const job = await raise("meter_installation", sp.servicePointId);
    const file = await filePhoto(env.t, env.orgA, "work_order", job.id, env.members.technician.userId);
    const m = await env.newMeter();
    await env.admin.metering.installations.install({ meterId: m.id, servicePointId: sp.servicePointId, installedAt: new Date(Date.now() - 86_400_000) });
    const squatted = await env.admin.metering.readings.record({ id: jobReadingId(job.id, "initial"), meterId: m.id, value: 5, readAt: new Date(), source: "office", photoFileId: file });
    expect(await env.supervisor().metering.readings.photo({ readingId: squatted.reading.id })).toMatchObject({ status: "none" });
  });

  it("works with Inventory unlicensed: Metering installs, nothing is recorded in Inventory, and the gate falls back to the checklist", async () => {
    await setEntitlements(env.t.app, env.orgA, ["accounts", "metering", "work-orders"]);
    const sp = await env.newServicePoint();
    const m = await env.newMeter();
    const job = await raise("meter_installation", sp.servicePointId);
    await complete(job.id, { serial: m.serial, initialReading: 3 });
    await drain();
    expect(await env.admin.metering.installations.list({ servicePointId: sp.servicePointId })).toHaveLength(1);
    const gate = (await env.admin.accounts.activation.status({ accountId: sp.accountId })).gates.find((g) => g.key === "meter_installed");
    expect(gate).toMatchObject({ via: "checklist" });
    await env.admin.accounts.activation.tick({ accountId: sp.accountId, gateKey: "meter_installed" });
    expect((await env.admin.accounts.activation.status({ accountId: sp.accountId })).gates.find((g) => g.key === "meter_installed")).toMatchObject({ state: "met", via: "checklist" });
    await expectCode(inv().stores.list(), "NOT_FOUND");
    expect((await open("METER_JOB_NOT_APPLIED")).filter((e) => String(e.dedupe_key).endsWith(job.id))).toEqual([]);
  });

  it("works with Work Orders unlicensed: the office installs in Metering, Inventory keeps custody by hand, the gate is the checklist's", async () => {
    await setEntitlements(env.t.app, env.orgA, ["accounts", "metering", "inventory"]);
    await expectCode(env.admin.workOrders.kinds(), "NOT_FOUND");
    const sp = await env.newServicePoint();
    const meter = await bothRegisters();
    await env.admin.metering.installations.install({ meterId: meter.meterId, servicePointId: sp.servicePointId, installedAt: new Date(Date.now() - 3_600_000), initialReading: { value: 1 } });
    expect((await env.admin.accounts.activation.status({ accountId: sp.accountId })).gates.find((g) => g.key === "meter_installed")).toMatchObject({ via: "checklist" });
    // Custody by hand: issue to the technician, install against the service point.
    await inv().serials.issue({ id: randomUUID(), serial: meter.serial, holder: { kind: "user", id: env.members.technician.userId } });
    await inv().serials.install({ id: randomUUID(), serial: meter.serial, servicePointId: sp.servicePointId });
    expect((await serialOf(meter.serial)).status).toBe("installed");
    // Removing at another service point is refused.
    await expectCode(inv().serials.remove({ id: randomUUID(), serial: meter.serial, servicePointId: randomUUID(), to: { storeId: meter.storeId } }), "PRECONDITION_FAILED");
    await inv().serials.remove({ id: randomUUID(), serial: meter.serial, servicePointId: sp.servicePointId, to: { storeId: meter.storeId } });
    expect((await serialOf(meter.serial)).status).toBe("removed");
    await inv().serials.returnToStore({ id: randomUUID(), serial: meter.serial, storeId: meter.storeId });
    expect((await serialOf(meter.serial)).status).toBe("in_store");
  });
});

describe("work-order materials and self-service (I-02)", () => {
  it("lets a technician consume and return from their own custody only", async () => {
    const room = await stockroom();
    const item = await inv().items.create({ code: uniq("PIPE"), name: "Fitting", kind: "consumable", unit: "each" });
    await inv().stock.receive({ id: randomUUID(), itemId: item.id, storeId: room.storeId, quantity: "10", unitCost: 200n });
    const tech = env.technician();
    const mine = { kind: "user" as const, id: env.members.technician.userId };
    const job = await raise("repair", (await env.newServicePoint()).servicePointId).catch(() => null);
    const workOrderId = job?.id ?? randomUUID();
    // Issuing is a supervisor's act.
    await expectCode(tech.inventory.stock.issue({ id: randomUUID(), itemId: item.id, storeId: room.storeId, holder: mine, quantity: "5" }), "FORBIDDEN");
    await inv().stock.issue({ id: randomUUID(), itemId: item.id, storeId: room.storeId, holder: mine, quantity: "5" });
    const used = await tech.inventory.stock.consume({ id: randomUUID(), itemId: item.id, from: { holder: mine }, quantity: "2", workOrderId });
    expect(used.workOrderId).toBe(workOrderId);
    await tech.inventory.stock.returnFromHolder({ id: randomUUID(), itemId: item.id, holder: mine, storeId: room.storeId, quantity: "1" });
    expect((await tech.inventory.stock.holder({ holder: mine }))[0]?.quantity).toBe("2.000");
    // Not another person's custody, a crew's, or a store's.
    await expectCode(tech.inventory.stock.consume({ id: randomUUID(), itemId: item.id, from: { holder: { kind: "user", id: env.members.supervisor.userId } }, quantity: "1" }), "FORBIDDEN");
    await expectCode(tech.inventory.stock.consume({ id: randomUUID(), itemId: item.id, from: { storeId: room.storeId }, quantity: "1" }), "FORBIDDEN");
    await expectCode(tech.inventory.stock.returnFromHolder({ id: randomUUID(), itemId: item.id, holder: { kind: "crew", id: randomUUID() }, storeId: room.storeId, quantity: "1" }), "FORBIDDEN");
    // The job's materials, by its id.
    expect((await inv().stock.movements({ workOrderId })).map((m) => m.kind)).toEqual(["consumption"]);
  });
});

describe("the nightly consistency check (I-03)", () => {
  const setConsistency = async (patch: Record<string, unknown>) => {
    const current = (await env.admin.config.list()).find((s) => s.key === "inventory.consistency")!;
    await env.admin.config.set({ key: "inventory.consistency", value: patch, expectedVersion: current.version });
  };
  const run = () => withTenant(env.t.app, env.orgA, (tx) => checkMeterConsistency(systemEnv(tx, env.orgA)));

  it("has pure rules that say what is wrong with one service point", () => {
    const fact = { commercialStatus: "ACTIVE", serviceStatus: "CONNECTED", accountNumber: "A-1" } as const;
    const base = { inventorySerial: null, meteringSerial: null, meteringLicensed: true, meteringSerialInInventory: null, everHadMeter: false };
    const cfg = { disconnectionRemovesMeter: false, connectedWithoutMeter: "after_removal" } as const;
    expect(consistencyFindings(fact, base, cfg)).toEqual([]);
    expect(consistencyFindings(fact, { ...base, everHadMeter: true }, cfg).map((f) => f.kind)).toEqual(["connected_no_meter"]);
    expect(consistencyFindings(fact, base, { ...cfg, connectedWithoutMeter: "always" }).map((f) => f.kind)).toEqual(["connected_no_meter"]);
    expect(consistencyFindings({ ...fact, serviceStatus: "DISCONNECTED" }, { ...base, meteringSerial: "S" }, cfg)).toEqual([]);
    expect(consistencyFindings({ ...fact, commercialStatus: "NEW", serviceStatus: "DISCONNECTED" }, { ...base, meteringSerial: "S" }, { ...cfg, disconnectionRemovesMeter: true })).toEqual([]);
    expect(consistencyFindings({ ...fact, serviceStatus: "DISCONNECTED" }, { ...base, meteringSerial: "S" }, { ...cfg, disconnectionRemovesMeter: true }).map((f) => f.kind)).toEqual(["disconnected_meter_installed"]);
    expect(consistencyFindings(fact, { ...base, meteringSerial: "S", meteringSerialInInventory: { status: "in_store" } }, cfg).map((f) => f.kind)).toEqual(["custody_mismatch"]);
    expect(consistencyFindings(fact, { ...base, inventorySerial: "S" }, cfg).map((f) => f.kind)).toEqual(["custody_mismatch"]);
    expect(consistencyFindings(fact, { ...base, inventorySerial: "S", meteringLicensed: false }, cfg)).toEqual([]);
    expect(consistencyFindings(fact, { ...base, inventorySerial: "A", meteringSerial: "B" }, cfg).map((f) => f.kind)).toEqual(["custody_mismatch"]);
  });

  it("flags a connected service without a meter, a meter in store that Metering calls installed and a disconnected service that kept its meter, then resolves each by itself", async () => {
    await setConsistency({ enabled: true, disconnectionRemovesMeter: true, connectedWithoutMeter: "always" });
    // 1. Active, connected, no meter at all.
    const bare = await env.newServicePoint();
    await env.admin.accounts.activate({ accountId: bare.accountId, reason: "test", override: true });
    // 2. Metering has the meter installed; Inventory still says in store.
    const split = await env.newServicePoint();
    const m = await bothRegisters();
    await env.admin.metering.installations.install({ meterId: m.meterId, servicePointId: split.servicePointId, installedAt: new Date(Date.now() - 3_600_000), initialReading: { value: 1 } });
    // 3. Disconnected with the meter still on.
    const off = await env.newServicePoint();
    const m2 = await bothRegisters();
    await env.admin.metering.installations.install({ meterId: m2.meterId, servicePointId: off.servicePointId, installedAt: new Date(Date.now() - 3_600_000), initialReading: { value: 1 } });
    await env.admin.accounts.activate({ accountId: off.accountId, reason: "test", override: true });
    await env.admin.accounts.disconnectService({ accountId: off.accountId, reason: "Unpaid" });
    await env.t.admin.execute(sql`update accounts.service_point set connection_status = 'DISCONNECTED' where id = ${off.servicePointId}`);
    await env.t.admin.execute(sql`update accounts.service_point set connection_status = 'CONNECTED' where id in (${bare.servicePointId}, ${split.servicePointId})`);

    const first = await run();
    expect(first.raised).toBeGreaterThanOrEqual(3);
    const keys = (await open("METER_CONSISTENCY")).map((e) => e.dedupe_key as string);
    expect(keys).toEqual(expect.arrayContaining([`meter_consistency:connected_no_meter:${bare.servicePointId}`, `meter_consistency:custody_mismatch:${split.servicePointId}`, `meter_consistency:disconnected_meter_installed:${off.servicePointId}`]));
    // Idempotent: a second run raises nothing new.
    expect((await run()).raised).toBe(0);

    // Fix: record the custody; take the meter off the disconnected point.
    await inv().serials.issue({ id: randomUUID(), serial: m.serial, holder: { kind: "user", id: env.members.technician.userId } });
    await inv().serials.install({ id: randomUUID(), serial: m.serial, servicePointId: split.servicePointId });
    await env.admin.metering.installations.remove({ meterId: m2.meterId, removedAt: new Date(Date.now() - 60_000), to: "in_stock", reason: "Disconnected" });
    const after = await run();
    expect(after.resolved).toBeGreaterThanOrEqual(2);
    const left = (await open("METER_CONSISTENCY")).map((e) => e.dedupe_key as string);
    expect(left).toEqual([`meter_consistency:connected_no_meter:${bare.servicePointId}`]);

    // Turning the check off resolves what is left; the sweep visits licensed organizations only.
    await setConsistency({ enabled: false });
    await sweepMeterConsistency(env.t.app);
    expect(await open("METER_CONSISTENCY")).toEqual([]);
  });

  it("does not look at Metering when it is unlicensed", async () => {
    await setEntitlements(env.t.app, env.orgA, ["accounts", "inventory"]);
    await setConsistency({ enabled: true, connectedWithoutMeter: "off" });
    await expect(run()).resolves.toMatchObject({ raised: 0 });
  });
});

describe("replays and automatic activation (C-06, W-03)", () => {
  it("replaying the job events changes nothing and raises nothing", async () => {
    const sp = await env.newServicePoint();
    const meter = await bothRegisters();
    const job = await raise("meter_installation", sp.servicePointId);
    await complete(job.id, { serial: meter.serial, initialReading: 7 });
    await drain();
    const before = (await serialOf(meter.serial)).trail.length;
    for (const name of ["metering.install_from_job", "inventory.custody_on_meter_installation"]) {
      const consumer = consumers.find((c) => c.name === name)!;
      expect(await replayEvents(env.t.app, consumer as never, { organizationId: env.orgA })).toBeGreaterThan(0);
    }
    expect((await serialOf(meter.serial)).trail).toHaveLength(before);
    expect((await open("METER_JOB_NOT_APPLIED")).filter((e) => String(e.dedupe_key).endsWith(job.id))).toEqual([]);
    expect(await env.admin.metering.installations.list({ servicePointId: sp.servicePointId })).toHaveLength(1);
  });

  it("activates the account by itself in auto mode once the meter is installed and read", async () => {
    const current = (await env.admin.config.list()).find((s) => s.key === "accounts.activation")!;
    await env.admin.config.set({ key: "accounts.activation", value: activationConfigSchema.parse({ mode: "auto", gates: { payment_threshold: { enabled: false } } }), expectedVersion: current.version });
    try {
      const sp = await env.newServicePoint();
      const meter = await bothRegisters();
      await complete((await raise("meter_installation", sp.servicePointId)).id, { serial: meter.serial, initialReading: 2 });
      await drain();
      expect((await env.admin.accounts.get({ id: sp.accountId })).commercialStatus).toBe("ACTIVE");
    } finally {
      const now = (await env.admin.config.list()).find((s) => s.key === "accounts.activation")!;
      await env.admin.config.set({ key: "accounts.activation", value: activationConfigSchema.parse({}), expectedVersion: now.version });
    }
  });
});
