import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryStorage } from "../../../kernel/storage";
import { createCaller } from "../../../root";
import { addMember, sessionOf, type Member } from "../../../test-support";
import { ago, expectCode, setupMeteringEnv, type MeteringEnv } from "./test-support";

/*
 * Phase 9 P1: what the technician app depends on (U-02, NF-14): photos for visits without a reading,
 * the route's walking order, the technician-safe name and address on tasks, the conflict rule for a
 * reading that arrives after someone else's, and retries (also racing ones) that never double up.
 */

let env: MeteringEnv;
let second: Member;
const memory = createMemoryStorage();
const withFiles = (m: Member) => createCaller({ db: env.pool.db, session: sessionOf(m), storage: memory.storage });
beforeAll(async () => {
  env = await setupMeteringEnv();
  second = await addMember(env.t, env.orgA, "technician");
});
afterAll(async () => {
  await env?.t.stop();
});

const cycle = "2026-05-31";

/** An active account with a connected service point on the route and a meter installed: it belongs on the round. */
async function live(routeId: string) {
  const customer = await env.admin.accounts.customers.create({ type: "person", name: `Holder ${randomUUID().slice(0, 6)}` });
  const account = await env.admin.accounts.create({ customerId: customer.id });
  await env.admin.accounts.activate({ accountId: account.id, reason: "Test", override: true });
  const scheme = (await env.admin.hierarchy.areas()).find((a) => a.level === "scheme")!;
  const sp = await env.admin.accounts.servicePoints.create({ accountId: account.id, address: "Plot 1", schemeId: scheme.id, routeId, connectionStatus: "CONNECTED" });
  const m = await env.newMeter();
  await env.admin.metering.installations.install({ meterId: m.id, servicePointId: sp.id, installedAt: ago(100), initialReading: { value: 100 } });
  return { servicePointId: sp.id };
}

describe("photos on a visit without a reading", () => {
  it("is announced after the visit, only by its reader, and confirmed once", async () => {
    const a = await env.installedMeter(100);
    const tech = withFiles(env.members.technician);
    const attemptId = randomUUID();
    const fileId = randomUUID();
    const photo = { id: fileId, subjectKind: "reading_attempt", subjectId: attemptId, fileName: "gate.jpg", mimeType: "image/jpeg" as const, sizeBytes: 1024 };

    // The visit has to exist first: the record goes before the photo.
    await expectCode(tech.files.announce(photo), "NOT_FOUND");
    const visit = { id: attemptId, servicePointId: a.servicePointId, outcome: "locked_premises" as const, attemptedAt: ago(1), cycleDate: cycle, photoFileId: fileId };
    await tech.metering.attempts.record(visit);
    // A retry of the record before the photo arrives changes nothing.
    expect((await tech.metering.attempts.record(visit)).replayed).toBe(true);

    await expectCode(withFiles(second).files.announce(photo), "FORBIDDEN");
    await expectCode(withFiles(env.members.cashier).files.announce(photo), "NOT_FOUND");
    const { upload } = await tech.files.announce(photo);
    memory.put(upload!.url.replace("memory://", ""), photo.sizeBytes);
    expect((await tech.files.confirm({ id: fileId })).problem ?? null).toBeNull();
    // Announce and confirm again (the phone was killed before it heard the answer).
    expect((await tech.files.announce(photo)).upload).toBeFalsy();
    expect((await tech.files.confirm({ id: fileId })).problem ?? null).toBeNull();
    const listed = await tech.files.list({ subjectKind: "reading_attempt", subjectId: attemptId });
    expect(listed.map((f) => f.id)).toEqual([fileId]);
    // Evidence is removed only by an approver.
    await expectCode(tech.files.remove({ id: fileId }), "FORBIDDEN");
  });
});

describe("walking sequence and the technician card", () => {
  it("freezes the route's order in the snapshot and returns name and address with the tasks", async () => {
    const route = (await env.admin.hierarchy.createRoute({ code: `W${Math.floor(Math.random() * 1e6)}`, name: "Walk route" })).id;
    const spA = await live(route);
    const spB = await live(route);
    const spC = await live(route);

    await expectCode(env.technician().accounts.servicePoints.setRouteOrder({ routeId: route, servicePointIds: [spB.servicePointId] }), "FORBIDDEN");
    await expectCode(env.admin.accounts.servicePoints.setRouteOrder({ routeId: route, servicePointIds: [spB.servicePointId, spB.servicePointId] }), "BAD_REQUEST");
    await expectCode(env.admin.accounts.servicePoints.setRouteOrder({ routeId: route, servicePointIds: [randomUUID()] }), "NOT_FOUND");
    await expectCode(env.limited().accounts.servicePoints.setRouteOrder({ routeId: route, servicePointIds: [spB.servicePointId] }), "FORBIDDEN");
    const set = await env.admin.accounts.servicePoints.setRouteOrder({ routeId: route, servicePointIds: [spC.servicePointId, spA.servicePointId] });
    expect(set).toMatchObject({ sequenced: 2, changed: 2 });
    expect(await env.admin.accounts.servicePoints.setRouteOrder({ routeId: route, servicePointIds: [spC.servicePointId, spA.servicePointId] })).toMatchObject({ changed: 0 });

    const snap = await env.supervisor().metering.snapshots.take({ routeId: route, cycleDate: cycle });
    const tasks = await env.technician().metering.snapshots.tasks({ snapshotId: snap.snapshot.id });
    expect(tasks.map((t) => [t.servicePointId, t.walkingSequence])).toEqual([
      [spC.servicePointId, 1],
      [spA.servicePointId, 2],
      [spB.servicePointId, null],
    ]);
    expect(tasks.every((t) => t.customerName && t.address === "Plot 1")).toBe(true);
    // Reordering later does not change the snapshot already taken.
    await env.admin.accounts.servicePoints.setRouteOrder({ routeId: route, servicePointIds: [spB.servicePointId] });
    expect((await env.technician().metering.snapshots.tasks({ snapshotId: snap.snapshot.id })).map((t) => t.walkingSequence)).toEqual([1, 2, null]);
    // The card carries only a name and an address.
    expect(Object.keys(tasks[0]!).filter((k) => ["phone", "email", "balance", "contacts"].includes(k))).toEqual([]);

    // A limited technician sees tasks only for the accounts in scope; nobody outside the tenant or without readings:read gets them.
    await expectCode(env.cashier().metering.snapshots.tasks({ snapshotId: snap.snapshot.id }), "FORBIDDEN");
    await expectCode(env.outsider().metering.snapshots.tasks({ snapshotId: snap.snapshot.id }), "NOT_FOUND");
    expect(await env.limited().metering.snapshots.tasks({ snapshotId: snap.snapshot.id })).toEqual([]);
  });
});

describe("a reading that arrives after someone else's for the same cycle", () => {
  it("is kept, flagged and under review; the earlier reading is untouched; a retry replays", async () => {
    const a = await env.installedMeter(100);
    const first = withFiles(env.members.technician);
    const late = withFiles(second);
    const one = await first.metering.attempts.record({ id: randomUUID(), servicePointId: a.servicePointId, outcome: "read_ok", attemptedAt: ago(3), cycleDate: cycle, reading: { value: 120, readAt: ago(3) } });
    expect(one.reading).toMatchObject({ cleared: true, flags: [] });

    const input = { id: randomUUID(), servicePointId: a.servicePointId, outcome: "read_ok" as const, attemptedAt: ago(2), cycleDate: cycle, reading: { id: randomUUID(), value: 121, readAt: ago(2) } };
    const two = await late.metering.attempts.record(input);
    expect(two.replayed).toBe(false);
    expect(two.reading).toMatchObject({ value: 121, status: "valid", cleared: false });
    expect(two.reading!.flags).toContain("CYCLE_CONFLICT");

    const again = await late.metering.attempts.record(input);
    expect(again).toMatchObject({ replayed: true, reading: { id: input.reading.id, cleared: false } });
    const all = await env.admin.metering.readings.list({ meterId: a.meter.id, status: "valid" });
    expect(all.filter((r) => r.kind === "actual" && r.value > 100).map((r) => r.value).sort()).toEqual([120, 121]);
    expect((await env.admin.metering.readings.get({ readingId: one.reading!.id })).cleared).toBe(true);
    const open = await env.t.admin.execute(sql`select 1 from kernel.exception where organization_id = ${env.orgA} and dedupe_key = ${`reading:${input.reading.id}`} and status <> 'resolved'`);
    expect(open).toHaveLength(1);
    // The reviewer decides.
    const approved = await env.supervisor().metering.readings.approve({ readingId: input.reading.id, reason: "Confirmed with the customer" });
    expect(approved.reading.cleared).toBe(true);
  });

  it("also conflicts with an office reading, but not with the reader's own earlier one", async () => {
    const a = await env.installedMeter(100);
    await env.admin.metering.readings.record({ id: randomUUID(), meterId: a.meter.id, value: 130, readAt: ago(4), source: "office" });
    const tech = env.technician();
    const res = await tech.metering.attempts.record({ id: randomUUID(), servicePointId: a.servicePointId, outcome: "read_ok", attemptedAt: ago(1), cycleDate: cycle, reading: { value: 133, readAt: ago(1) } });
    expect(res.reading!.flags).toContain("CYCLE_CONFLICT");

    const b = await env.installedMeter(100);
    await tech.metering.attempts.record({ id: randomUUID(), servicePointId: b.servicePointId, outcome: "read_ok", attemptedAt: ago(5), cycleDate: cycle, reading: { value: 110, readAt: ago(5) } });
    const own = await tech.metering.attempts.record({ id: randomUUID(), servicePointId: b.servicePointId, outcome: "read_ok", attemptedAt: ago(1), cycleDate: cycle, reading: { value: 112, readAt: ago(1) } });
    expect(own.reading!.flags).toContain("CYCLE_CONFLICT");
    // Without a cycle date there is nothing to conflict with.
    const c = await env.installedMeter(100);
    await env.admin.metering.readings.record({ id: randomUUID(), meterId: c.meter.id, value: 130, readAt: ago(4), source: "office" });
    expect((await tech.metering.attempts.record({ servicePointId: c.servicePointId, outcome: "read_ok", attemptedAt: ago(1), reading: { value: 133, readAt: ago(1) } })).reading!.flags).not.toContain("CYCLE_CONFLICT");
  });
});

describe("a re-read by the same reader, or a customer's own reading, after a valid one for the cycle", () => {
  const openExceptions = async (readingId: string) => (await env.t.admin.execute(sql`select 1 from kernel.exception where organization_id = ${env.orgA} and dedupe_key = ${`reading:${readingId}`} and status <> 'resolved'`)).length;

  it("keeps the second reading, uncleared and flagged, leaves the first and bills the first; a replay by id replays", async () => {
    const a = await env.installedMeter(100);
    const tech = env.technician();
    const one = await tech.metering.attempts.record({ id: randomUUID(), servicePointId: a.servicePointId, outcome: "read_ok", attemptedAt: ago(3), cycleDate: cycle, reading: { value: 120, readAt: ago(3) } });
    const input = { id: randomUUID(), servicePointId: a.servicePointId, outcome: "read_ok" as const, attemptedAt: ago(1), cycleDate: cycle, reading: { id: randomUUID(), value: 125, readAt: ago(1) } };
    const two = await tech.metering.attempts.record(input);
    expect(two.replayed).toBe(false);
    expect(two.reading).toMatchObject({ value: 125, status: "valid", cleared: false });
    expect(two.reading!.flags).toContain("CYCLE_CONFLICT");
    expect(await openExceptions(input.reading.id)).toBe(1);
    // The first is untouched and is still the only baseline.
    expect(await env.admin.metering.readings.get({ readingId: one.reading!.id })).toMatchObject({ value: 120, status: "valid", cleared: true });
    const cleared = await env.admin.metering.readings.list({ meterId: a.meter.id, status: "valid" });
    expect(cleared.filter((r) => r.cleared && r.value > 100).map((r) => r.value)).toEqual([120]);
    // A resend of the same visit replays: no new row, no second exception.
    const again = await tech.metering.attempts.record(input);
    expect(again).toMatchObject({ replayed: true, reading: { id: input.reading.id, cleared: false } });
    expect((await env.admin.metering.readings.list({ meterId: a.meter.id, status: "valid" })).filter((r) => r.value > 100)).toHaveLength(2);
    expect(await openExceptions(input.reading.id)).toBe(1);
  });

  it("records a same-reader repeat of the identical value as a confirming reading: kept, never a baseline, nothing to review", async () => {
    const a = await env.installedMeter(100);
    const tech = env.technician();
    await tech.metering.attempts.record({ id: randomUUID(), servicePointId: a.servicePointId, outcome: "read_ok", attemptedAt: ago(3), cycleDate: cycle, reading: { value: 140, readAt: ago(3) } });
    const input = { id: randomUUID(), servicePointId: a.servicePointId, outcome: "read_ok" as const, attemptedAt: ago(1), cycleDate: cycle, reading: { id: randomUUID(), value: 140, readAt: ago(1) } };
    const two = await tech.metering.attempts.record(input);
    expect(two.reading).toMatchObject({ value: 140, status: "valid", cleared: false });
    expect(two.reading!.flags).not.toContain("CYCLE_CONFLICT");
    expect(await openExceptions(input.reading.id)).toBe(0);
    expect((await tech.metering.attempts.record(input)).replayed).toBe(true);
    // A different value from the same reader is a disagreement.
    const three = await tech.metering.attempts.record({ id: randomUUID(), servicePointId: a.servicePointId, outcome: "read_ok", attemptedAt: ago(1), cycleDate: cycle, reading: { value: 141, readAt: ago(1) } });
    expect(three.reading!.flags).toContain("CYCLE_CONFLICT");
  });

  it("sends a customer's own second reading, far above the days between, the same way", async () => {
    const a = await env.installedMeter(100);
    // Two earlier intervals at about a unit a day, so the comparison itself has history to judge by.
    for (const [d, v] of [[60, 130], [30, 160]] as const) await env.admin.metering.readings.record({ id: randomUUID(), meterId: a.meter.id, value: v, readAt: ago(d), source: "office" });
    const thisCycle = ago(5).toISOString().slice(0, 10);
    await env.technician().metering.attempts.record({ id: randomUUID(), servicePointId: a.servicePointId, outcome: "read_ok", attemptedAt: ago(3), cycleDate: thisCycle, reading: { value: 190, readAt: ago(3) } });
    const id = randomUUID();
    const { withTenant } = await import("@flowless/db");
    const { systemEnv } = await import("../../../kernel/action-env");
    const { recordReading } = await import("../readings");
    const res = await withTenant(env.t.app, env.orgA, (tx) => recordReading(systemEnv(tx, env.orgA) as never, { id, meterId: a.meter.id, value: 230, readAt: ago(1), quality: "good", note: "", rolloverConfirmed: false }, { source: "customer", cycleDate: thisCycle }));
    expect(res.reading).toMatchObject({ value: 230, status: "valid", cleared: false });
    expect(res.reading.flags).toContain("CYCLE_CONFLICT");
    expect(await openExceptions(id)).toBe(1);
    // The comparison itself (not a validation flag) says why: 40 units in two days against about a unit a day.
    const [c] = await env.t.admin.execute<{ reason: string; origin: string }>(sql`select reason, origin from metering.reading_disagreement where customer_reading_id = ${id}`);
    expect(c).toMatchObject({ reason: "excess", origin: "detected" });
    const [ex] = await env.t.admin.execute<{ type: string }>(sql`select type from kernel.exception where dedupe_key = ${`reading:${id}`}`);
    expect(ex?.type).toBe("READING_DISAGREEMENT");
  });
});

describe("a day's visits synced with retries", () => {
  it("leaves exactly one attempt and one reading per visit, whatever is resent and however it races", async () => {
    const tech = env.technician();
    const points = [];
    for (let i = 0; i < 40; i++) points.push(await env.installedMeter(100));
    const visits = points.map((p, i) => ({
      id: randomUUID(),
      servicePointId: p.servicePointId,
      outcome: i % 4 === 0 ? ("locked_premises" as const) : ("read_ok" as const),
      attemptedAt: ago(1),
      cycleDate: "2026-06-30",
      ...(i % 4 === 0 ? {} : { reading: { id: randomUUID(), value: 105 + i, readAt: ago(1) } }),
    }));
    // Each visit is sent three times at once (a killed request whose first try is still running), then again afterwards.
    await Promise.all(visits.flatMap((v) => [0, 1, 2].map(() => tech.metering.attempts.record(v))));
    const results = await Promise.all(visits.map((v) => tech.metering.attempts.record(v)));
    expect(results.every((r) => r.replayed)).toBe(true);
    const ids = visits.map((v) => `'${v.id}'`).join(",");
    const [attempts] = await env.t.admin.execute<{ n: string }>(sql.raw(`select count(*) n from metering.read_attempt where id in (${ids})`));
    expect(Number(attempts?.n)).toBe(40);
    const readingIds = visits.flatMap((v) => (v.reading ? [`'${v.reading.id}'`] : [])).join(",");
    const [readings] = await env.t.admin.execute<{ n: string }>(sql.raw(`select count(*) n from metering.reading where id in (${readingIds})`));
    expect(Number(readings?.n)).toBe(30);
    // A different request under a used id is refused, not merged.
    await expectCode(tech.metering.attempts.record({ ...visits[1]!, outcome: "meter_faulty", reading: undefined }), "CONFLICT");
  });
});
