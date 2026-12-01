import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenant } from "@flowless/db";
import { runJobs } from "../../../kernel/jobs";
import { createMemoryStorage } from "../../../kernel/storage";
import { jobs } from "../../../wiring";
import { createCaller } from "../../../root";
import { addMember, sessionOf, type Member } from "../../../test-support";
import { recordReading } from "../readings";
import { meteringPhotosSchema } from "../settings";
import { systemEnv } from "../../../kernel/action-env";
import { ago, expectCode, setupMeteringEnv, type MeteringEnv } from "./test-support";

/*
 * Photo evidence on readings (M-04, M-05, X-02, NF-24, NF-32): while `metering.photos.required` is on, a person-entered
 * reading without a photo is accepted, cleared or flagged as before, and put in the queue as READING_PHOTO_MISSING.
 */

let env: MeteringEnv;
const memory = createMemoryStorage();
const withFiles = (m: Member) => createCaller({ db: env.pool.db, session: sessionOf(m), storage: memory.storage });

beforeAll(async () => {
  env = await setupMeteringEnv();
});
afterAll(async () => {
  await env?.pool.close();
  await env?.t.stop();
});

const items = (readingId: string) =>
  env.t.admin.execute<{ type: string; status: string; owner_user_id: string | null; occurrences: number; route_id: string | null; area_id: string | null; subject_kind: string; subject_ref: string }>(
    sql`select type, status, owner_user_id, occurrences, route_id, area_id, subject_kind, subject_ref from kernel.exception where dedupe_key = ${`reading-photo:${readingId}`}`,
  );
const open = async (readingId: string) => (await items(readingId)).filter((i) => i.status !== "resolved");

const record = (meterId: string, value: number, extra: Record<string, unknown> = {}) =>
  env.technician().metering.readings.record({ id: randomUUID(), meterId, value, readAt: ago(10), source: "technician", ...extra });

const checkOf = (readingId: string) =>
  env.t.admin.execute<{ status: string; run_at: string; result: unknown }>(sql`select status, run_at, result from kernel.job where type = 'metering.check_reading_photo' and idempotency_key = ${`reading-photo:${readingId}`}`);
/** Brings the waiting checks of these readings due and runs the worker's pass. */
async function runChecks(...readingIds: string[]) {
  for (const id of readingIds) await env.t.admin.execute(sql`update kernel.job set run_at = now() - interval '1 second' where idempotency_key = ${`reading-photo:${id}`} and status = 'queued'`);
  for (;;) if ((await runJobs(env.t.app, jobs, { batch: 50 })).claimed === 0) return;
}
const title = async (readingId: string) => (await env.t.admin.execute<{ title: string }>(sql`select title from kernel.exception where dedupe_key = ${`reading-photo:${readingId}`}`))[0]?.title;
/** A reading naming a photo that is not up yet. */
async function waiting(value = 130) {
  const a = await env.installedMeter(100);
  const fileId = randomUUID();
  const { reading } = await record(a.meter.id, value, { photoFileId: fileId });
  return { ...a, reading, fileId };
}
async function upload(subjectKind: string, subjectId: string, fileId: string, who: Member = env.members.technician) {
  const caller = withFiles(who);
  const { upload: target } = await caller.files.announce({ id: fileId, subjectKind, subjectId, fileName: "dial.jpg", mimeType: "image/jpeg", sizeBytes: 500 });
  memory.put(target!.url.replace("memory://", ""), 500);
  await caller.files.confirm({ id: fileId });
}

async function setRequired(required: boolean) {
  const found = (await env.admin.config.list()).find((s) => s.key === "metering.photos")!;
  await env.admin.config.set({ key: "metering.photos", value: { required }, expectedVersion: found.latestVersion });
}

describe("the rule", () => {
  it("is on by default, readable by whoever captures readings, and changed only with settings:manage", async () => {
    expect((await env.admin.config.list()).find((s) => s.key === "metering.photos")).toMatchObject({ value: { required: true }, isDefault: true });
    expect(await env.technician().metering.readings.photoRule()).toEqual({ required: true });
    await expectCode(env.cashier().metering.readings.photoRule(), "FORBIDDEN");
    await expectCode(env.bare().metering.readings.photoRule(), "NOT_FOUND");
    await expectCode(env.technician().config.set({ key: "metering.photos", value: { required: false }, expectedVersion: 0 }), "FORBIDDEN");
  });

  it("accepts a reading without a photo, leaves it cleared, and queues it once for the person who entered it", async () => {
    const a = await env.installedMeter(100);
    const id = randomUUID();
    const input = { id, meterId: a.meter.id, value: 130, readAt: ago(10), source: "technician" as const };
    const { reading } = await env.technician().metering.readings.record(input);
    expect(reading).toMatchObject({ cleared: true, flags: [] });
    expect(await items(id)).toMatchObject([{ type: "READING_PHOTO_MISSING", status: "open", owner_user_id: env.members.technician.userId, occurrences: 1, route_id: env.routes.route.id, subject_kind: "reading", subject_ref: id }]);
    expect((await env.technician().metering.readings.record(input)).replayed).toBe(true);
    expect(await items(id)).toMatchObject([{ occurrences: 1 }]);
    // A replay after the item was resolved raises nothing new either.
    await env.supervisor().metering.readings.void({ readingId: id, reason: "Wrong meter" });
    await env.technician().metering.readings.record(input);
    expect(await items(id)).toMatchObject([{ status: "resolved", occurrences: 1 }]);
  });

  it("asks nothing of a reading with a photo, an estimate, an imported reading, or any reading while it is off", async () => {
    const a = await env.installedMeter(100);
    expect(await items((await record(a.meter.id, 110, { photoFileId: randomUUID() })).reading.id)).toEqual([]);
    const estimate = await env.supervisor().metering.readings.recordEstimate({ meterId: a.meter.id, value: 112, readAt: ago(9) });
    expect(await items(estimate.reading.id)).toEqual([]);
    const imported = await env.admin.metering.readings.record({ meterId: a.meter.id, value: 114, readAt: ago(8), source: "import" });
    expect(await items(imported.reading.id)).toEqual([]);
    await setRequired(false);
    expect(await env.technician().metering.readings.photoRule()).toEqual({ required: false });
    const off = await record(a.meter.id, 120, { readAt: ago(7) });
    expect(await items(off.reading.id)).toEqual([]);
    await setRequired(true);
  });

  it("covers office readings, visits that read the meter, and meter installation, removal and replacement", async () => {
    const a = await env.installedMeter(100);
    // The installation's initial reading in the fixture has no photo.
    expect(await open(a.initialReading.id)).toMatchObject([{ owner_user_id: env.members.admin.userId }]);
    const office = await env.admin.metering.readings.record({ meterId: a.meter.id, value: 110, readAt: ago(20), source: "office" });
    expect(await open(office.reading.id)).toHaveLength(1);
    const visit = await env.technician().metering.attempts.record({ id: randomUUID(), servicePointId: a.servicePointId, outcome: "read_ok", attemptedAt: ago(10), reading: { value: 130 } });
    expect(await open(visit.reading!.id)).toHaveLength(1);
    const missed = await env.technician().metering.attempts.record({ id: randomUUID(), servicePointId: a.servicePointId, outcome: "locked_premises", attemptedAt: ago(9) });
    expect(missed.reading).toBeNull();

    const next = await env.newMeter();
    const swapped = await env.admin.metering.installations.replace({ oldMeterId: a.meter.id, newMeterId: next.id, replacedAt: ago(5), reason: "Faulty", finalReading: { value: 140, photoFileId: randomUUID() }, initialReading: { value: 0 } });
    expect(await open(swapped.finalReading.id)).toEqual([]);
    expect(await open(swapped.initialReading.id)).toHaveLength(1);
    const removed = await env.admin.metering.installations.remove({ meterId: next.id, removedAt: ago(2), reason: "Closed", finalReading: { value: 4 } });
    expect(await open(removed.finalReading!.id)).toHaveLength(1);
  });

  it("keeps the review exception of a flagged reading apart, and approving resolves both", async () => {
    const a = await env.installedMeter(100);
    const low = await record(a.meter.id, 90);
    expect(low.reading).toMatchObject({ cleared: false, flags: ["BELOW_LAST"] });
    const keys = () => env.t.admin.execute<{ dedupe_key: string }>(sql`select dedupe_key from kernel.exception where subject_ref = ${low.reading.id} and status <> 'resolved' order by dedupe_key`);
    expect((await keys()).map((k) => k.dedupe_key)).toEqual([`reading-photo:${low.reading.id}`, `reading:${low.reading.id}`]);
    await env.supervisor().metering.readings.approve({ readingId: low.reading.id, reason: "Checked on site" });
    expect(await keys()).toHaveLength(0);
  });

  it("approving an already cleared reading changes nothing about it but accepts the missing photo, once", async () => {
    const a = await env.installedMeter(100);
    const { reading } = await record(a.meter.id, 130);
    expect((await env.supervisor().metering.readings.approve({ readingId: reading.id, reason: "Dial checked" })).replayed).toBe(true);
    expect(await items(reading.id)).toMatchObject([{ status: "resolved" }]);
    await env.supervisor().metering.readings.approve({ readingId: reading.id, reason: "Again" });
    const [audit] = await env.t.admin.execute<{ n: string }>(sql`select count(*) n from kernel.audit_log where action = 'metering.reading_photo_accept' and subject_id = ${reading.id}`);
    expect(Number(audit!.n)).toBe(1);
  });

  it("counts confirming readings", async () => {
    const a = await env.installedMeter(100);
    const cycle = ago(15).toISOString().slice(0, 10);
    const visit = (value: number, daysAgo: number) => env.technician().metering.attempts.record({ id: randomUUID(), servicePointId: a.servicePointId, outcome: "read_ok", attemptedAt: ago(daysAgo), cycleDate: cycle, reading: { value } });
    await visit(130, 10);
    const again = await visit(130, 9);
    expect(again.reading).toMatchObject({ cleared: false });
    expect(await open(again.reading!.id)).toHaveLength(1);
  });
});

describe("corrections", () => {
  it("move the item to the replacement when there is no photo anywhere", async () => {
    const a = await env.installedMeter(100);
    const first = await record(a.meter.id, 130);
    const fixed = await env.supervisor().metering.readings.correct({ readingId: first.reading.id, value: 131, source: "office", reason: "Typo" });
    expect(await items(first.reading.id)).toMatchObject([{ status: "resolved" }]);
    expect(await open(fixed.reading.id)).toMatchObject([{ owner_user_id: env.members.supervisor.userId }]);
  });

  it("raise nothing when a reading they replace had a photo, however far back", async () => {
    const a = await env.installedMeter(100);
    const first = await record(a.meter.id, 130, { photoFileId: randomUUID() });
    const one = await env.supervisor().metering.readings.correct({ readingId: first.reading.id, value: 131, source: "office", reason: "Typo" });
    const two = await env.supervisor().metering.readings.correct({ readingId: one.reading.id, value: 132, source: "office", reason: "Typo again" });
    expect([await items(one.reading.id), await items(two.reading.id)]).toEqual([[], []]);
    expect(await env.supervisor().metering.readings.photo({ readingId: two.reading.id })).toEqual({ status: "pending", fileId: first.reading.photoFileId, inheritedFromReadingId: first.reading.id, missingPhotoExceptionId: null });
  });
});

describe("accepting a customer's reading", () => {
  it("raises nothing for the reading it makes, and deciding the case closes the customer's item", async () => {
    const a = await env.installedMeter(100);
    const cycleDay = ago(3);
    const staff = await env.technician().metering.readings.record({ id: randomUUID(), meterId: a.meter.id, value: 197, readAt: cycleDay, source: "technician" });
    const customer = await env.admin.metering.readings.record({ id: randomUUID(), meterId: a.meter.id, value: 150, readAt: new Date(cycleDay.getTime() + 60_000), source: "customer" });
    expect(await open(customer.reading.id)).toHaveLength(1);
    const found = (await env.supervisor().metering.disagreements.byReading({ readingId: customer.reading.id }))!;
    const accepted = await env.supervisor().metering.disagreements.acceptCustomer({ id: found.id, reason: "The customer is right" });
    expect(await items(accepted.resultReadingId!)).toEqual([]);
    expect(await open(customer.reading.id)).toEqual([]);
    // The superseded technician reading's item went with the correction.
    expect(await open(staff.reading.id)).toEqual([]);

    const b = await env.installedMeter(100);
    await env.technician().metering.readings.record({ id: randomUUID(), meterId: b.meter.id, value: 197, readAt: cycleDay, source: "technician" });
    const second = await env.admin.metering.readings.record({ id: randomUUID(), meterId: b.meter.id, value: 150, readAt: new Date(cycleDay.getTime() + 60_000), source: "customer" });
    const other = (await env.supervisor().metering.disagreements.byReading({ readingId: second.reading.id }))!;
    await env.supervisor().metering.disagreements.confirmStaff({ id: other.id, reason: "The reader is right" });
    expect(await open(second.reading.id)).toEqual([]);
  });
});

describe("readings.photo", () => {
  it("says none, not uploaded yet, or gives a short-lived link, only to those who may see the reading", async () => {
    const a = await env.installedMeter(100);
    const none = await record(a.meter.id, 110);
    expect(await env.technician().metering.readings.photo({ readingId: none.reading.id })).toEqual({ status: "none", missingPhotoExceptionId: null });

    const fileId = randomUUID();
    const tech = withFiles(env.members.technician);
    const { reading } = await tech.metering.readings.record({ id: randomUUID(), meterId: a.meter.id, value: 120, readAt: ago(8), source: "technician", photoFileId: fileId });
    const pending = { status: "pending", fileId, inheritedFromReadingId: null, missingPhotoExceptionId: null };
    expect(await tech.metering.readings.photo({ readingId: reading.id })).toEqual(pending);
    const { upload } = await tech.files.announce({ id: fileId, subjectKind: "reading", subjectId: reading.id, fileName: "dial.jpg", mimeType: "image/jpeg", sizeBytes: 900 });
    expect(await tech.metering.readings.photo({ readingId: reading.id })).toEqual(pending);
    memory.put(upload!.url.replace("memory://", ""), 900);
    await tech.files.confirm({ id: fileId });
    expect(await tech.metering.readings.photo({ readingId: reading.id })).toMatchObject({ status: "uploaded", fileId, inheritedFromReadingId: null, fileName: "dial.jpg", mimeType: "image/jpeg", url: expect.stringContaining("memory://") });

    // Another reading naming the same file does not get a link to it.
    const borrowed = await record(a.meter.id, 125, { readAt: ago(7), photoFileId: fileId });
    expect(await env.supervisor().metering.readings.photo({ readingId: borrowed.reading.id })).toEqual({ status: "none", missingPhotoExceptionId: expect.any(String) });
    // Nor does it count as a photo: the borrowing reading is queued at once.
    expect(await open(borrowed.reading.id)).toHaveLength(1);
    expect(await checkOf(borrowed.reading.id)).toEqual([]);

    await expectCode(env.cashier().metering.readings.photo({ readingId: reading.id }), "FORBIDDEN");
    await expectCode(env.limited().metering.readings.photo({ readingId: reading.id }), "NOT_FOUND");
    await expectCode(env.outsider().metering.readings.photo({ readingId: reading.id }), "NOT_FOUND");
  });

  it("finds the photo uploaded under the visit that recorded the reading", async () => {
    const a = await env.installedMeter(100);
    const fileId = randomUUID();
    const tech = withFiles(env.members.technician);
    const attemptId = randomUUID();
    const visit = await tech.metering.attempts.record({ id: attemptId, servicePointId: a.servicePointId, outcome: "read_ok", attemptedAt: ago(4), reading: { value: 130 }, photoFileId: fileId });
    const { upload } = await tech.files.announce({ id: fileId, subjectKind: "reading_attempt", subjectId: attemptId, fileName: "dial.jpg", mimeType: "image/jpeg", sizeBytes: 700 });
    memory.put(upload!.url.replace("memory://", ""), 700);
    await tech.files.confirm({ id: fileId });
    expect(await tech.metering.readings.photo({ readingId: visit.reading!.id })).toMatchObject({ status: "uploaded", fileId });
  });
});

describe("a photo that never arrives", () => {
  it("is waited for as long as the grace period says; stored settings without one read as 72 hours", async () => {
    expect(meteringPhotosSchema.parse({ required: false })).toEqual({ required: false, graceHours: 72 });
    const before = Date.now();
    const w = await waiting();
    expect(await items(w.reading.id)).toEqual([]);
    const [job] = await checkOf(w.reading.id);
    expect(job!.status).toBe("queued");
    expect(Math.abs(new Date(job!.run_at).getTime() - before - 72 * 3_600_000)).toBeLessThan(60_000);
    // Not due yet: the worker leaves it alone.
    await runJobs(env.t.app, jobs, { batch: 50 });
    expect(await items(w.reading.id)).toEqual([]);

    const found = (await env.admin.config.list()).find((s) => s.key === "metering.photos")!;
    await env.admin.config.set({ key: "metering.photos", value: { required: true, graceHours: 5 }, expectedVersion: found.latestVersion });
    const start = Date.now();
    const short = await waiting();
    expect(Math.abs(new Date((await checkOf(short.reading.id))[0]!.run_at).getTime() - start - 5 * 3_600_000)).toBeLessThan(60_000);
    await setRequired(true);
  });

  it("queues the reading when the check runs, once, and a late upload closes it", async () => {
    const w = await waiting();
    await runChecks(w.reading.id);
    expect(await open(w.reading.id)).toMatchObject([{ owner_user_id: env.members.technician.userId, occurrences: 1, route_id: env.routes.route.id }]);
    expect(await title(w.reading.id)).toMatch(/never arrived/);
    await runChecks(w.reading.id);
    expect(await items(w.reading.id)).toMatchObject([{ occurrences: 1 }]);
    await upload("reading", w.reading.id, w.fileId);
    expect(await items(w.reading.id)).toMatchObject([{ status: "resolved" }]);
    expect(await env.technician().metering.readings.get({ readingId: w.reading.id })).toMatchObject({ cleared: true });
  });

  it("raises for an announced file whose bytes never came, and nothing when the photo is up in time", async () => {
    const pending = await waiting();
    await withFiles(env.members.technician).files.announce({ id: pending.fileId, subjectKind: "reading", subjectId: pending.reading.id, fileName: "d.jpg", mimeType: "image/jpeg", sizeBytes: 5 });
    const onTime = await waiting();
    await upload("reading", onTime.reading.id, onTime.fileId);
    expect((await checkOf(onTime.reading.id))[0]).toMatchObject({ status: "done" });
    await runChecks(pending.reading.id, onTime.reading.id);
    expect(await open(pending.reading.id)).toHaveLength(1);
    expect(await items(onTime.reading.id)).toEqual([]);
  });

  it("does not count a file that turns up under something else", async () => {
    const w = await waiting();
    const other = await record(w.meter.id, 140, { readAt: ago(5), photoFileId: randomUUID() });
    await upload("reading", other.reading.id, w.fileId);
    await runChecks(w.reading.id);
    expect(await open(w.reading.id)).toHaveLength(1);
    expect(await title(w.reading.id)).toMatch(/No photo/);
    expect(await env.technician().metering.readings.photo({ readingId: w.reading.id })).toMatchObject({ status: "none" });
  });

  it("closes the item when the photo arrives under the visit", async () => {
    const a = await env.installedMeter(100);
    const fileId = randomUUID();
    const attemptId = randomUUID();
    const visit = await env.technician().metering.attempts.record({ id: attemptId, servicePointId: a.servicePointId, outcome: "read_ok", attemptedAt: ago(4), reading: { value: 130 }, photoFileId: fileId });
    await runChecks(visit.reading!.id);
    expect(await open(visit.reading!.id)).toHaveLength(1);
    await upload("reading_attempt", attemptId, fileId);
    expect(await open(visit.reading!.id)).toEqual([]);
  });

  it("asks nothing when the rule is off at the time of the check", async () => {
    const w = await waiting();
    await setRequired(false);
    await runChecks(w.reading.id);
    expect(await items(w.reading.id)).toEqual([]);
    await setRequired(true);
  });

  it("is judged by the rule when the check runs, so a reading recorded while it was off is still checked", async () => {
    await setRequired(false);
    const w = await waiting();
    await setRequired(true);
    await runChecks(w.reading.id);
    expect(await open(w.reading.id)).toHaveLength(1);
  });

  it("drops the check once the reading was reviewed: approved, voided or corrected", async () => {
    const approved = await waiting();
    expect((await env.supervisor().metering.readings.approve({ readingId: approved.reading.id, reason: "Seen" })).replayed).toBe(true);
    const audit = () => env.t.admin.execute<{ n: string }>(sql`select count(*) n from kernel.audit_log where action = 'metering.reading_photo_accept' and subject_id = ${approved.reading.id}`);
    await env.supervisor().metering.readings.approve({ readingId: approved.reading.id, reason: "Again" });
    expect(Number((await audit())[0]!.n)).toBe(1);
    const flagged = await waiting(90);
    await env.supervisor().metering.readings.approve({ readingId: flagged.reading.id, reason: "Seen" });
    const voided = await waiting();
    await env.supervisor().metering.readings.void({ readingId: voided.reading.id, reason: "Wrong meter" });
    const ids = [approved, flagged, voided].map((w) => w.reading.id);
    for (const id of ids) expect((await checkOf(id))[0]).toMatchObject({ status: "done" });
    await runChecks(...ids);
    for (const id of ids) expect(await items(id)).toEqual([]);
  });

  it("moves with a correction that inherits the photo, and a late upload closes the correction's item", async () => {
    const w = await waiting();
    const fixed = await env.supervisor().metering.readings.correct({ readingId: w.reading.id, value: 131, source: "office", reason: "Typo" });
    expect((await checkOf(w.reading.id))[0]).toMatchObject({ status: "done" });
    await runChecks(w.reading.id, fixed.reading.id);
    expect(await items(w.reading.id)).toEqual([]);
    expect(await open(fixed.reading.id)).toHaveLength(1);
    await upload("reading", w.reading.id, w.fileId, env.members.supervisor);
    expect(await open(fixed.reading.id)).toEqual([]);
  });

  it("accepts a correction that names the photo of the reading it corrects", async () => {
    const w = await waiting();
    await upload("reading", w.reading.id, w.fileId);
    const fixed = await env.supervisor().metering.readings.correct({ readingId: w.reading.id, value: 131, source: "office", reason: "Typo", photoFileId: w.fileId });
    expect(await items(fixed.reading.id)).toEqual([]);
    expect(await withFiles(env.members.supervisor).metering.readings.photo({ readingId: fixed.reading.id })).toMatchObject({ status: "uploaded", fileId: w.fileId });
  });

  it("is never queued for estimates, imports, legacy readings or readings the system makes", async () => {
    const a = await env.installedMeter(100);
    const fileId = randomUUID();
    const imported = await env.admin.metering.readings.record({ meterId: a.meter.id, value: 110, readAt: ago(9), source: "import", photoFileId: fileId });
    const made = await withTenant(env.t.app, env.orgA, async (tx) => {
      const base = { meterId: a.meter.id, quality: "good" as const, note: "", rolloverConfirmed: false, photoFileId: fileId };
      const legacy = await recordReading(systemEnv(tx, env.orgA), { ...base, value: 112, readAt: ago(8) }, { source: "office", legacy: { voided: false } });
      const exempt = await recordReading(systemEnv(tx, env.orgA), { ...base, value: 114, readAt: ago(7) }, { source: "office", photoExempt: true });
      const estimate = await recordReading(systemEnv(tx, env.orgA), { ...base, value: 116, readAt: ago(6) }, { source: "estimate" });
      return [legacy, exempt, estimate].map((r) => r.reading.id);
    });
    for (const id of [imported.reading.id, ...made]) expect(await checkOf(id)).toEqual([]);
  });
});

describe("the missing-photo item on readings.photo", () => {
  it("names the open item only to those who may see it, and resolving it there works", async () => {
    const a = await env.installedMeter(100);
    const { reading } = await record(a.meter.id, 130);
    const [row] = await env.t.admin.execute<{ id: string }>(sql`select id from kernel.exception where dedupe_key = ${`reading-photo:${reading.id}`}`);
    expect(await env.supervisor().metering.readings.photo({ readingId: reading.id })).toEqual({ status: "none", missingPhotoExceptionId: row!.id });
    // A member limited to the reading's route sees it; the id of another reading is never given.
    const scoped = await addMember(env.t, env.orgA, "supervisor");
    await env.admin.access.setScope({ userId: scoped.userId, areaIds: [], routeIds: [env.routes.route.id] });
    expect(await env.as(scoped).metering.readings.photo({ readingId: reading.id })).toMatchObject({ missingPhotoExceptionId: row!.id });
    // A technician reads readings and exceptions only if the role says so.
    const mine = await env.technician().access.me();
    expect((await env.technician().metering.readings.photo({ readingId: reading.id })).missingPhotoExceptionId).toBe(mine.permissions.includes("exceptions:read") ? row!.id : null);

    await env.supervisor().exceptions.resolve({ id: row!.id, note: "Dial checked on site" });
    expect(await items(reading.id)).toMatchObject([{ status: "resolved" }]);
    expect(await env.supervisor().metering.readings.photo({ readingId: reading.id })).toEqual({ status: "none", missingPhotoExceptionId: null });
    expect(await env.technician().metering.readings.get({ readingId: reading.id })).toMatchObject({ cleared: true, status: "valid" });
  });
});
