import { configVersion, withTenant } from "@flowless/db";
import { addDays, startOfDayIn, todayIn } from "@flowless/shared-types";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { systemEnv } from "./kernel/action-env";
import { setEntitlements } from "./kernel/entitlement-store";
import { drainOutbox, replayEvents } from "./kernel/events";
import { WorkRegistry } from "./kernel/work";
import { bulkInflow, bulkSchedule, recordFromBulkJob, sweepBulkReadingJobs } from "./modules/metering";
import { ago, expectCode, filePhoto, setupMeteringEnv, type MeteringEnv } from "./modules/metering/test/test-support";
import { syncNrwExceptions } from "./modules/nrw/exceptions";
import { addMember, type Member } from "./test-support";
import { staffCovering } from "./modules/work-orders";
import { consumers, work } from "./wiring";

/* Scheduled bulk meter reading jobs (M-12, W-01, W-02, W-03): the worker's sweep, the job in the field and the reading. */

let env: MeteringEnv;
let scheme: string;
/** A technician whose scope is the DMAs' scheme. */
let reader: Member;
beforeAll(async () => {
  env = await setupMeteringEnv();
  scheme = (await env.admin.hierarchy.areas()).find((a) => a.level === "scheme")!.id;
  reader = await addMember(env.t, env.orgA, "technician");
  await env.admin.access.setScope({ userId: reader.userId, areaIds: [scheme], routeIds: [] });
});
afterAll(() => env?.t.stop());

const FULL = ["accounts", "metering", "work-orders", "nrw"] as const;
beforeEach(async () => {
  await setEntitlements(env.t.app, env.orgA, [...FULL]);
  await schedule([]);
  await sweep(); // whatever the earlier test left behind resolves
});

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const rows = (q: ReturnType<typeof sql>) => env.t.admin.execute<Row>(q);
const ZONE = "Africa/Nairobi";
const today = () => todayIn(ZONE);
/** Noon (organization time) `days` from today, for passes on later days. */
const later = (days: number) => new Date(startOfDayIn(addDays(today(), days), ZONE).getTime() + 12 * 3_600_000);
const sweep = (now?: Date, registry: WorkRegistry = work) => sweepBulkReadingJobs(env.t.app, registry, now);
const drain = () => drainOutbox(env.t.app, consumers);

type Entry = { dmaId: string; everyDays?: number; startDate?: string; mode?: "off" | "one_off" | "repeating"; endDate?: string | null; assigneeUserId?: string | null };

async function saveSetting(who: ReturnType<MeteringEnv["as"]>, entries: unknown[]) {
  const current = (await who.config.list()).find((c) => c.key === "metering.bulk_schedules")!;
  await who.config.set({ key: "metering.bulk_schedules", value: { schedules: entries }, expectedVersion: current.latestVersion });
}
/** Daily from today, assigned to the reader, unless said otherwise. */
const schedule = (entries: Entry[]) =>
  saveSetting(env.admin, entries.map((e) => ({ everyDays: 1, startDate: today(), mode: "repeating", assigneeUserId: reader.userId, ...e })));

/** A DMA with one inlet meter installed 40 days ago, reading 1000. */
async function inlet() {
  const dmaId = (await env.admin.hierarchy.createArea({ level: "dma", code: `D-${randomUUID().slice(0, 6)}`, name: `DMA ${randomUUID().slice(0, 4)}`, parentId: scheme })).id;
  const meter = (await env.admin.metering.meters.register({ serial: `B-${randomUUID().slice(0, 6)}`, dialDigits: 6, kind: "bulk", dmaId })).meter;
  const point = await env.newServicePoint();
  await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: point.servicePointId, installedAt: later(-40), initialReading: { value: 1000 } });
  return { dmaId, meter, ...point };
}
type Inlet = Awaited<ReturnType<typeof inlet>>;

const jobsOf = (i: Inlet) =>
  rows(sql`select id, code, status, kind, area_id, assigned_to_user_id, created_by_user_id, due_at from work_orders.work_order where asset_id = ${i.servicePointId} order by created_at, code`);
const readingsOf = async (meterId: string) => (await env.admin.metering.readings.list({ meterId })).filter((r) => r.purpose === "routine");
const openOf = (type: string) => rows(sql`select dedupe_key, detail, owner_user_id, area_id, occurrences, raised_at, subject_ref from kernel.exception where organization_id = ${env.orgA} and type = ${type} and status <> 'resolved' order by dedupe_key`);
const notRaised = () => openOf("BULK_READING_JOB_NOT_RAISED");

const finish = (
  jobId: string,
  o: { capture?: Record<string, unknown>; outcome?: "done" | "partial" | "no_fault"; occurredAt?: Date; type?: "complete" | "submit" } = {},
  who = env.as(reader),
) =>
  who.workOrders.transition({
    eventId: randomUUID(),
    workOrderId: jobId,
    action: { type: o.type ?? "complete", outcome: o.outcome ?? "done", ...(o.capture ? { capture: o.capture } : {}) },
    ...(o.occurredAt ? { occurredAt: o.occurredAt } : {}),
    position: { latitude: -1.2, longitude: 36.9 },
  });

describe("who a schedule can be assigned to (metering.bulk.assignees)", () => {
  const assignees = (dmaId: string, who: Member = env.members.admin) => env.as(who).metering.bulk.assignees({ dmaId });

  it("lists the staff who carry out jobs and cover the DMA, as the sweep checks them", async () => {
    const i = await inlet();
    // `env.members.limited` is a technician restricted to a route, so no DMA is theirs.
    const got = await assignees(i.dmaId);
    expect(got.available).toBe(true);
    expect(got.userIds).toContain(reader.userId);
    expect(got.userIds).toContain(env.members.technician.userId);
    expect(got.userIds).not.toContain(env.members.limited.userId);
    expect(got.userIds).not.toContain(env.members.clerk.userId);
    expect(got.userIds).not.toContain(env.members.outsider.userId);
    expect([...got.userIds].sort()).toEqual([...(await withTenant(env.t.app, env.orgA, (tx) => staffCovering(tx, i.dmaId)))].sort());
  });

  it("answers with nobody, not an error, while Work Orders is not licensed in full", async () => {
    const i = await inlet();
    for (const modules of [["accounts", "metering"], ["accounts", "metering", "gis"]] as const) {
      await setEntitlements(env.t.app, env.orgA, [...modules]);
      expect(await assignees(i.dmaId)).toEqual({ available: false, userIds: [] });
    }
    await setEntitlements(env.t.app, env.orgA, ["accounts", "work-orders"]);
    await expectCode(assignees(i.dmaId), "NOT_FOUND", /not licensed/);
  });

  it("needs settings:manage and a live DMA inside the caller's scope", async () => {
    const i = await inlet();
    await expectCode(assignees(i.dmaId, env.members.supervisor), "FORBIDDEN", /settings:manage/);
    await expectCode(assignees(scheme), "NOT_FOUND");
    await expectCode(assignees(randomUUID()), "NOT_FOUND");
    await expectCode(assignees(i.dmaId, env.members.outsider), "NOT_FOUND");

    const other = await inlet();
    const scoped = await addMember(env.t, env.orgA, "owner");
    await env.admin.access.setScope({ userId: scoped.userId, areaIds: [i.dmaId], routeIds: [] });
    expect((await assignees(i.dmaId, scoped)).available).toBe(true);
    await expectCode(assignees(other.dmaId, scoped), "NOT_FOUND");

    await env.admin.hierarchy.archiveArea({ id: other.dmaId });
    await expectCode(assignees(other.dmaId), "NOT_FOUND");
  });
});

describe("the sweep raises the jobs a schedule asks for", () => {
  it("raises one daily job in the saver's name, never piles up, records the completed reading and raises the next one", async () => {
    const i = await inlet();
    await schedule([{ dmaId: i.dmaId }]);
    expect(await sweep()).toBe(1);
    expect(await sweep()).toBe(0);
    // A missed day adds no second job: the first one goes overdue.
    expect(await sweep(later(1))).toBe(0);
    expect(await sweep(later(4))).toBe(0);
    const [job, ...others] = await jobsOf(i);
    expect(others).toEqual([]);
    expect(job).toMatchObject({ kind: "bulk_reading", status: "pending", area_id: i.dmaId, assigned_to_user_id: reader.userId, created_by_user_id: env.members.admin.userId });
    expect(new Date(job!.due_at).getTime()).toBe(startOfDayIn(addDays(today(), 1), ZONE).getTime() - 1000);

    // The assignee, limited to the scheme, sees the job and completes it.
    const mine = await env.as(reader).workOrders.byId({ id: job!.id });
    expect(mine).toMatchObject({ title: `Read bulk meter ${i.meter.serial}`, assetId: i.servicePointId });
    const at = new Date(Date.now() - 60_000);
    expect((await finish(job!.id, { capture: { dial: 1500, notes: "Chamber dry" }, occurredAt: at })).outcome).toBe("applied");

    // Between the completion and the event's delivery, nothing new is raised.
    expect(await sweep()).toBe(0);
    await drain();
    const [reading] = await readingsOf(i.meter.id);
    expect(reading).toMatchObject({ value: 1500, source: "technician", cleared: true, readerUserId: reader.userId, note: "Chamber dry" });
    expect(reading!.readAt).toEqual(at);
    const inflow = await withTenant(env.t.app, env.orgA, (tx) => bulkInflow(tx, { dmaId: i.dmaId, from: addDays(today(), -30), to: addDays(today(), -1) }));
    expect(inflow.complete).toBe(true);
    expect(inflow.net).toBeGreaterThan(0);

    expect(await sweep()).toBe(0);
    expect(await sweep(later(1))).toBe(1);
    expect((await jobsOf(i)).map((j) => j.status)).toEqual(["completed", "pending"]);

    // A replay of the events records nothing twice and complains about nothing.
    expect(await replayEvents(env.t.app, recordFromBulkJob, { organizationId: env.orgA })).toBeGreaterThan(0);
    expect(await readingsOf(i.meter.id)).toHaveLength(1);
    expect(await openOf("METER_JOB_NOT_APPLIED")).toEqual([]);
    expect(await notRaised()).toEqual([]);
    // M-04: a bulk reading is a person's reading; without a photo the reader is asked about it, once.
    expect((await openOf("READING_PHOTO_MISSING")).filter((e) => e.subject_ref === reading!.id)).toMatchObject([{ owner_user_id: reader.userId, occurrences: 1 }]);
  });

  it("puts the job's photo on the reading, so nothing is asked (M-04)", async () => {
    const i = await inlet();
    await schedule([{ dmaId: i.dmaId }]);
    await sweep();
    const [job] = await jobsOf(i);
    const photo = await filePhoto(env.t, env.orgA, "work_order", job!.id, reader.userId);
    await filePhoto(env.t, env.orgA, "work_order", job!.id, reader.userId, { status: "pending" });
    await finish(job!.id, { capture: { dial: 1500 } });
    await drain();
    const [reading] = await readingsOf(i.meter.id);
    expect(reading!.photoFileId).toBe(photo);
    expect(await env.admin.metering.readings.photo({ readingId: reading!.id })).toMatchObject({ status: "uploaded", fileId: photo });
    expect((await openOf("READING_PHOTO_MISSING")).filter((e) => e.subject_ref === reading!.id)).toEqual([]);
    expect(await replayEvents(env.t.app, recordFromBulkJob, { organizationId: env.orgA })).toBeGreaterThan(0);
    expect(await readingsOf(i.meter.id)).toHaveLength(1);
  });

  it("raises a one-off once, from its start date, and not again after it is cancelled", async () => {
    const i = await inlet();
    await schedule([{ dmaId: i.dmaId, mode: "one_off", startDate: addDays(today(), 2) }]);
    expect(await sweep()).toBe(0);
    expect(await sweep(later(2))).toBe(1);
    const [job] = await jobsOf(i);
    await env.admin.workOrders.cancel({ id: job!.id });
    expect(await sweep(later(2))).toBe(0);
    expect(await sweep(later(30))).toBe(0);
    expect(await jobsOf(i)).toHaveLength(1);
    // Still not read: the schedule goes on saying so (NRW's exception reads this).
    const due = await withTenant(env.t.app, env.orgA, (tx) => bulkSchedule(tx, addDays(today(), 30)));
    expect(due.find((d) => d.meterId === i.meter.id)).toMatchObject({ due: true, dueDate: addDays(today(), 2), mode: "one_off" });
  });

  it("drops a one-off from the schedule once the meter is read", async () => {
    const i = await inlet();
    await schedule([{ dmaId: i.dmaId, mode: "one_off" }]);
    await sweep();
    await finish((await jobsOf(i))[0]!.id, { capture: { dial: 1200 } });
    await drain();
    expect((await env.admin.metering.bulk.schedule({})).filter((d) => d.meterId === i.meter.id)).toEqual([]);
    expect(await sweep(later(5))).toBe(0);
    expect(await jobsOf(i)).toHaveLength(1);
  });

  it("skips a cancelled occurrence and raises on the next date of the cadence", async () => {
    const i = await inlet();
    // Every 7 days since 40 days ago: the installation reading makes it due 33 days ago, so today's occurrence is 33 days ago plus 28.
    await schedule([{ dmaId: i.dmaId, everyDays: 7, startDate: addDays(today(), -60) }]);
    expect(await sweep()).toBe(1);
    await env.admin.workOrders.cancel({ id: (await jobsOf(i))[0]!.id });
    expect(await sweep()).toBe(0);
    expect(await sweep(later(1))).toBe(0);
    expect(await sweep(later(7))).toBe(1);
    expect(await jobsOf(i)).toHaveLength(2);
  });

  it("raises nothing after the end date, and the schedule ends once nothing more falls due in it", async () => {
    const i = await inlet();
    await expectCode(schedule([{ dmaId: i.dmaId, endDate: addDays(today(), -1) }]), "BAD_REQUEST", /end date/);
    // A window that ended before the sweep saw it: no job, but the missed reading stays overdue.
    await schedule([{ dmaId: i.dmaId, startDate: addDays(today(), -10), endDate: addDays(today(), -5) }]);
    expect(await sweep()).toBe(0);
    expect((await env.admin.metering.bulk.schedule({})).find((d) => d.meterId === i.meter.id)).toMatchObject({ due: true });

    await schedule([{ dmaId: i.dmaId, endDate: today() }]);
    expect(await sweep()).toBe(1);
    await finish((await jobsOf(i))[0]!.id, { capture: { dial: 1100 } });
    await drain();
    expect((await env.admin.metering.bulk.schedule({})).filter((d) => d.meterId === i.meter.id)).toEqual([]);
    expect(await sweep(later(1))).toBe(0);
    expect(await jobsOf(i)).toHaveLength(1);
  });

  it("leaves a schedule with no task mode as it was: a due date, no job, the end date ignored", async () => {
    const i = await inlet();
    await saveSetting(env.admin, [{ dmaId: i.dmaId, everyDays: 30, startDate: "2025-01-01" }]);
    const stored = (await env.admin.config.list()).find((c) => c.key === "metering.bulk_schedules")!.value;
    expect(stored).toEqual({ schedules: [{ dmaId: i.dmaId, everyDays: 30, startDate: "2025-01-01", mode: "off", endDate: null, assigneeUserId: null }] });
    expect(await sweep()).toBe(0);
    await saveSetting(env.admin, [{ dmaId: i.dmaId, everyDays: 30, startDate: "2025-01-01", endDate: "2025-01-02" }]);
    const due = (await env.admin.metering.bulk.schedule({})).find((d) => d.meterId === i.meter.id);
    expect(due).toMatchObject({ due: true, dueDate: addDays(today(), -10), mode: "off" });
    expect(await jobsOf(i)).toEqual([]);
    expect(await notRaised()).toEqual([]);
  });
});

describe("what a completed reading job records", () => {
  /** A one-off job for a fresh inlet, raised. */
  async function raisedJob() {
    const i = await inlet();
    await schedule([{ dmaId: i.dmaId }]);
    await sweep();
    return { i, jobId: (await jobsOf(i))[0]!.id as string };
  }
  const notApplied = async (jobId: string) => (await openOf("METER_JOB_NOT_APPLIED")).filter((e) => String(e.dedupe_key).endsWith(jobId));

  it("nothing when the reading was not taken, and the next occurrence is raised", async () => {
    const { i, jobId } = await raisedJob();
    // A finished-as-done job needs the dial; one closed otherwise does not.
    const refused = await finish(jobId);
    expect(refused).toMatchObject({ outcome: "rejected" });
    expect((await finish(jobId, { outcome: "no_fault" })).outcome).toBe("applied");
    await drain();
    expect(await readingsOf(i.meter.id)).toEqual([]);
    expect(await notApplied(jobId)).toEqual([]);
    expect(await sweep()).toBe(0);
    expect(await sweep(later(1))).toBe(1);
  });

  it("a flagged reading, left uncleared for review", async () => {
    const { i, jobId } = await raisedJob();
    await finish(jobId, { capture: { dial: 900 } });
    await drain();
    const [reading] = await readingsOf(i.meter.id);
    expect(reading).toMatchObject({ value: 900, cleared: false });
    expect(reading!.flags.length).toBeGreaterThan(0);
    expect((await openOf("READING_EXCEPTION")).length).toBeGreaterThan(0);
    expect(await notApplied(jobId)).toEqual([]);
    expect(await sweep()).toBe(0);
    expect(await sweep(later(1))).toBe(1);
  });

  it("a confirmed rollover, cleared", async () => {
    const { i, jobId } = await raisedJob();
    await env.technician().metering.readings.record({ meterId: i.meter.id, value: 999_000, readAt: ago(10), source: "technician" });
    await finish(jobId, { capture: { dial: 100, rollover: true } });
    await drain();
    expect((await readingsOf(i.meter.id)).find((r) => r.value === 100)).toMatchObject({ rolloverConfirmed: true });
  });

  it("the submission's time for a reviewed job, never later than the server heard of it", async () => {
    await env.admin.config.set({ key: "work-orders.kind_policy", value: { bulk_reading: { review: "required" } }, expectedVersion: 0 });
    const { i, jobId } = await raisedJob();
    const at = new Date(Date.now() - 120_000);
    await finish(jobId, { type: "submit", capture: { dial: 1300 }, occurredAt: at });
    expect(await sweep(later(1))).toBe(0); // awaiting review is open
    await env.admin.workOrders.review({ eventId: randomUUID(), workOrderId: jobId, decision: "approve" });
    await drain();
    expect((await readingsOf(i.meter.id))[0]!.readAt).toEqual(at);
    await env.admin.config.set({ key: "work-orders.kind_policy", value: {}, expectedVersion: 1 });

    const ahead = await raisedJob();
    const before = Date.now();
    await finish(ahead.jobId, { capture: { dial: 1400 }, occurredAt: new Date(Date.now() + 3 * 3_600_000) });
    await drain();
    const stored = (await readingsOf(ahead.i.meter.id))[0]!.readAt.getTime();
    expect(stored).toBeGreaterThanOrEqual(before);
    expect(stored).toBeLessThanOrEqual(Date.now());
  });

  it("an exception when the meter was changed between the raise and the reading, and the old meter's reading when it was changed after", async () => {
    const replace = async (i: Inlet, replacedAt: Date) => {
      const next = (await env.admin.metering.meters.register({ serial: `B2-${randomUUID().slice(0, 6)}`, dialDigits: 6, kind: "bulk", dmaId: i.dmaId })).meter;
      await env.admin.metering.installations.replace({ oldMeterId: i.meter.id, newMeterId: next.id, replacedAt, reason: "Stuck", finalReading: { value: 1600 }, initialReading: { value: 0 } });
      return next;
    };
    const before = await raisedJob();
    const next = await replace(before.i, new Date());
    await finish(before.jobId, { capture: { dial: 1700 } });
    await drain();
    expect(await readingsOf(next.id)).toEqual([]);
    expect(await readingsOf(before.i.meter.id)).toEqual([]);
    expect((await notApplied(before.jobId))[0]!.detail).toMatch(/changed after the job was raised/);

    // Read first (on a device, offline), replaced afterwards, synced last.
    const after = await raisedJob();
    const readAt = new Date();
    await replace(after.i, new Date(readAt.getTime() + 1));
    await finish(after.jobId, { capture: { dial: 1550 }, occurredAt: readAt });
    await drain();
    expect((await readingsOf(after.i.meter.id)).map((r) => r.value)).toEqual([1550]);
    expect(await notApplied(after.jobId)).toEqual([]);
  });

  it("an exception for a dial the meter cannot show, and for a job raised on a customer's meter", async () => {
    const { i, jobId } = await raisedJob();
    await finish(jobId, { capture: { dial: 10_000_000 } });
    await drain();
    expect(await readingsOf(i.meter.id)).toEqual([]);
    expect((await notApplied(jobId))[0]!.detail).toMatch(/6-digit/);

    const customer = await env.installedMeter();
    const manual = await env.admin.workOrders.create({ kind: "bulk_reading", title: "By hand", assetId: customer.servicePointId, assigneeId: reader.userId });
    await finish(manual.id, { capture: { dial: 150 } });
    await drain();
    expect(await readingsOf(customer.meter.id)).toEqual([]);
    expect((await notApplied(manual.id))[0]!.detail).toMatch(/not a bulk or master meter/);
  });
});

describe("a job that cannot be raised is an exception with an owner, until it can be", () => {
  const only = async () => {
    const open = await notRaised();
    expect(open).toHaveLength(1);
    return open[0]!;
  };

  it("no assignee, then an assignee who cannot do it, then fixed", async () => {
    const i = await inlet();
    await schedule([{ dmaId: i.dmaId, assigneeUserId: null }]);
    expect(await sweep()).toBe(0);
    expect(await sweep()).toBe(0);
    const first = await only();
    expect(first).toMatchObject({ dedupe_key: `bulk_job:dma:${i.dmaId}:no_assignee`, owner_user_id: env.members.admin.userId, area_id: i.dmaId, occurrences: 1 });
    expect(first.raised_at).toBeTruthy();

    // A clerk carries out no jobs; the limited technician covers only a route; a member of another organization is nobody here.
    for (const userId of [env.members.clerk.userId, env.members.limited.userId, env.members.outsider.userId]) {
      await schedule([{ dmaId: i.dmaId, assigneeUserId: userId }]);
      expect(await sweep()).toBe(0);
      expect((await only()).dedupe_key).toBe(`bulk_job:dma:${i.dmaId}:assignee_ineligible`);
    }
    expect(await jobsOf(i)).toEqual([]);
    await schedule([{ dmaId: i.dmaId }]);
    expect(await sweep()).toBe(1);
    expect(await notRaised()).toEqual([]);
  });

  it("Work Orders unlicensed: no job, and the NRW overdue exception still comes from the schedule", async () => {
    const i = await inlet();
    await schedule([{ dmaId: i.dmaId, startDate: addDays(today(), -3) }]);
    await setEntitlements(env.t.app, env.orgA, ["accounts", "metering", "nrw"]);
    expect(await sweep()).toBe(0);
    expect((await only()).dedupe_key).toBe(`bulk_job:dma:${i.dmaId}:unlicensed`);
    await withTenant(env.t.app, env.orgA, (tx) => syncNrwExceptions(systemEnv(tx, env.orgA), today()));
    expect((await openOf("NRW_BULK_READING_MISSING")).map((e) => e.subject_ref)).toContain(i.meter.serial);
    expect(await jobsOf(i)).toEqual([]);
    // GIS alone is only the basic level of work.
    await setEntitlements(env.t.app, env.orgA, ["accounts", "metering", "nrw", "gis"]);
    expect(await sweep()).toBe(0);
    await setEntitlements(env.t.app, env.orgA, [...FULL]);
    expect(await sweep()).toBe(1);
    expect(await notRaised()).toEqual([]);
  });

  it("nobody known to have saved the schedule, a refused raise, and switching the jobs off", async () => {
    const i = await inlet();
    const next = (await env.admin.config.list()).find((c) => c.key === "metering.bulk_schedules")!.latestVersion + 1;
    await withTenant(env.t.app, env.orgA, (tx) =>
      tx.insert(configVersion).values({
        organizationId: env.orgA,
        key: "metering.bulk_schedules",
        version: next,
        value: { schedules: [{ dmaId: i.dmaId, everyDays: 1, startDate: today(), mode: "repeating", assigneeUserId: reader.userId }] },
        effectiveFrom: new Date(),
      }),
    );
    expect(await sweep()).toBe(0);
    expect(await only()).toMatchObject({ dedupe_key: `bulk_job:dma:${i.dmaId}:no_author`, owner_user_id: null });

    // Someone changes it and saves it again: the job would now be raised in their name.
    await schedule([{ dmaId: i.dmaId, everyDays: 2 }]);
    // A registry without the kind: raising is refused.
    expect(await sweep(undefined, new WorkRegistry())).toBe(0);
    const refused = await only();
    expect(refused).toMatchObject({ dedupe_key: `bulk_job:meter:${i.meter.id}`, owner_user_id: env.members.admin.userId, subject_ref: i.meter.serial });
    expect(refused.detail).toMatch(/could not be raised/);
    await schedule([{ dmaId: i.dmaId, mode: "off" }]);
    expect(await sweep()).toBe(0);
    expect(await notRaised()).toEqual([]);
  });

  it("a pass that fails altogether", async () => {
    const i = await inlet();
    const next = (await env.admin.config.list()).find((c) => c.key === "metering.bulk_schedules")!.latestVersion + 1;
    await env.t.admin.execute(sql`insert into kernel.config_version (organization_id, key, version, value, effective_from, created_by_user_id) values (${env.orgA}, 'metering.bulk_schedules', ${next}, '{"schedules": "broken"}'::jsonb, now(), ${env.members.admin.userId})`);
    expect(await sweep()).toBe(0);
    expect(await sweep()).toBe(0);
    expect(await only()).toMatchObject({ dedupe_key: "bulk_job:sweep", owner_user_id: env.members.admin.userId, occurrences: 1 });
    await env.t.admin.execute(sql`delete from kernel.config_version where organization_id = ${env.orgA} and key = 'metering.bulk_schedules' and version = ${next}`);
    await schedule([{ dmaId: i.dmaId }]);
    expect(await sweep()).toBe(1);
    expect(await notRaised()).toEqual([]);
  });
});

describe("tenants", () => {
  it("keeps each organization's schedules, jobs and exceptions to itself", async () => {
    const i = await inlet();
    await schedule([{ dmaId: i.dmaId }]);
    // B (Accounts and Metering only) schedules its own inlet; C (no Metering) is never swept.
    const other = env.outsider();
    const schemeB = (await other.hierarchy.createArea({ level: "scheme", code: "SB", name: "B scheme" })).id;
    const dmaB = (await other.hierarchy.createArea({ level: "dma", code: "DB", name: "B DMA", parentId: schemeB })).id;
    const meterB = (await other.metering.meters.register({ serial: `OTHER-${randomUUID().slice(0, 6)}`, dialDigits: 6, kind: "bulk", dmaId: dmaB })).meter;
    const customer = await other.accounts.customers.create({ type: "person", name: "B" });
    const account = await other.accounts.create({ customerId: customer.id });
    const point = await other.accounts.servicePoints.create({ accountId: account.id, address: "B plot", schemeId: schemeB });
    await other.metering.installations.install({ meterId: meterB.id, servicePointId: point.id, installedAt: ago(40), initialReading: { value: 1 } });
    await saveSetting(other, [{ dmaId: dmaB, everyDays: 1, startDate: today(), mode: "repeating", assigneeUserId: env.members.outsider.userId }]);

    expect(await sweep()).toBe(1);
    const jobs = await rows(sql`select organization_id, asset_id from work_orders.work_order where asset_id in (${i.servicePointId}, ${point.id})`);
    expect(jobs).toEqual([{ organization_id: env.orgA, asset_id: i.servicePointId }]);
    const exceptions = await rows(sql`select organization_id, dedupe_key from kernel.exception where type = 'BULK_READING_JOB_NOT_RAISED' and status <> 'resolved'`);
    expect(exceptions).toEqual([{ organization_id: env.orgB, dedupe_key: `bulk_job:dma:${dmaB}:unlicensed` }]);
    await setEntitlements(env.t.app, env.orgB, ["accounts", "metering", "work-orders"]);
    expect(await sweep()).toBe(1);
    expect((await env.admin.workOrders.list({})).some((j) => j.assetId === point.id)).toBe(false);
    await setEntitlements(env.t.app, env.orgB, ["accounts", "metering"]);
  });
});
