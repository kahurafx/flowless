import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ago, expectCode, setupMeteringEnv, type MeteringEnv } from "./test-support";

let env: MeteringEnv;
beforeAll(async () => {
  env = await setupMeteringEnv();
});
afterAll(() => env?.t.stop());

const rowsOf = async (key: string, params: Record<string, unknown> = {}) => (await env.admin.reports.run({ key, params })).rows;

// Phase 9 P4: how often a reader's readings are disputed by customers, and how often the customer was right.
describe("reader quality report", () => {
  it("counts a reader's readings, the cases against them and the confirmed errors, per reader and date range", async () => {
    const tech = env.members.technician.userId;
    const sup = env.members.admin.userId;
    const a = await env.installedMeter(100);
    const b = await env.installedMeter(100);
    const c = await env.installedMeter(100);
    const d = await env.installedMeter(100);
    const read = (caller: ReturnType<typeof env.technician>, m: { meter: { id: string } }, value: number) => caller.metering.readings.record({ meterId: m.meter.id, value, readAt: ago(10), source: "technician" });
    await read(env.technician(), a, 130);
    await read(env.technician(), b, 130);
    await read(env.technician(), c, 130);
    await read(env.admin, d, 130);
    // Two of the technician's readings are disputed by customers (lower than the reader's, a day later); the customer was right once.
    const disputed = [];
    for (const m of [a, b]) disputed.push(await env.admin.metering.readings.record({ meterId: m.meter.id, value: 120, readAt: ago(9), source: "customer" }));
    const cases = await env.admin.metering.disagreements.list({ state: "open" });
    const mine = cases.filter((x) => [a.accountId, b.accountId].includes(x.accountId!));
    expect(mine).toHaveLength(2);
    const first = mine.find((x) => x.accountId === a.accountId)!;
    await env.admin.metering.disagreements.acceptCustomer({ id: first.id, reason: "The photo shows 120" });
    await env.admin.metering.disagreements.confirmStaff({ id: mine.find((x) => x.accountId === b.accountId)!.id, reason: "The reader's photo shows 130" });

    const rows = await rowsOf("metering.reader_quality", { groupBy: ["readerUserId"] });
    const techRow = rows.find((r) => r.readerUserId === tech)!;
    expect(techRow).toMatchObject({ readings: 3, disagreements: 2, confirmedErrors: 1, errorsPerThousand: 333 });
    expect(rows.find((r) => r.readerUserId === sup)).toMatchObject({ readings: 1, disagreements: 0, confirmedErrors: 0, errorsPerThousand: 0 });
    // The corrected reading that replaced the reader's is not counted as the reader's own.
    expect(rows.reduce((n, r) => n + Number(r.readings), 0)).toBeGreaterThanOrEqual(4);
    // Date range and reader filters.
    expect(await rowsOf("metering.reader_quality", { groupBy: [], measures: ["readings"], readerUserId: tech, from: "2000-01-01", to: "2000-01-02" })).toEqual([{ readings: 0 }]);
    expect(await rowsOf("metering.reader_quality", { groupBy: [], measures: ["readings", "disagreements"], readerUserId: tech })).toEqual([{ readings: 3, disagreements: 2 }]);
    // Read-only and permissioned like the other metering reports.
    await expectCode(env.cashier().reports.run({ key: "metering.reader_quality", params: {} }), "FORBIDDEN");
    await expectCode(env.bare().reports.run({ key: "metering.reader_quality", params: {} }), "NOT_FOUND");
  });
});

// X-01: reports from the append-only attempts and readings.
describe("metering reports", () => {
  it("counts visits by outcome and route, and lists the miss and zero-consumption streaks", async () => {
    const missed = await env.installedMeter(100);
    const stuck = await env.installedMeter(100);
    const fine = await env.installedMeter(100);
    await env.admin.metering.snapshots.take({ routeId: env.routes.route.id, cycleDate: "2026-01-31" });

    await env.admin.metering.attempts.record({ servicePointId: missed.servicePointId, outcome: "locked_premises", attemptedAt: ago(5) });
    await env.admin.metering.attempts.record({ servicePointId: missed.servicePointId, outcome: "meter_faulty", attemptedAt: ago(4) });
    await env.admin.metering.attempts.record({ servicePointId: fine.servicePointId, outcome: "read_ok", attemptedAt: ago(3), reading: { value: 130 } });
    for (const d of [30, 20, 10]) await env.admin.metering.readings.record({ meterId: stuck.meter.id, value: 100, readAt: ago(d), source: "technician" });
    await env.admin.metering.readings.record({ meterId: fine.meter.id, value: 135, readAt: ago(1), source: "technician" });

    const byOutcome = await rowsOf("metering.readings_by_outcome", { groupBy: ["outcome", "routeId"] });
    expect(byOutcome).toEqual(
      expect.arrayContaining([
        { outcome: "locked_premises", routeId: env.routes.route.id, visits: 1, withReading: 0, servicePoints: 1 },
        { outcome: "read_ok", routeId: env.routes.route.id, visits: 1, withReading: 1, servicePoints: 1 },
      ]),
    );
    expect(await rowsOf("metering.readings_by_outcome", { groupBy: [], measures: ["visits"], outcome: "meter_faulty" })).toEqual([{ visits: 1 }]);
    expect(await rowsOf("metering.readings_by_outcome", { groupBy: [], measures: ["visits"], routeId: env.routes.otherRoute.id })).toEqual([{ visits: 0 }]);

    const streaks = await rowsOf("metering.read_streaks");
    const of = (sp: string) => streaks.find((r) => r.servicePointId === sp);
    expect(of(missed.servicePointId)).toMatchObject({ misses: 2, zeroStreak: 0, routeId: env.routes.route.id });
    expect(of(stuck.servicePointId)).toMatchObject({ misses: 0, zeroStreak: 3 });
    expect(of(fine.servicePointId)).toBeUndefined();
    expect((await rowsOf("metering.read_streaks", { minMisses: 2 })).map((r) => r.servicePointId)).toEqual([missed.servicePointId]);
    expect((await rowsOf("metering.read_streaks", { minZeroStreak: 3 })).map((r) => r.servicePointId)).toEqual([stuck.servicePointId]);
  });

  it("needs readings:read and a Metering licence", async () => {
    await expectCode(env.cashier().reports.run({ key: "metering.read_streaks", params: {} }), "FORBIDDEN");
    await expectCode(env.bare().reports.run({ key: "metering.read_streaks", params: {} }), "NOT_FOUND");
    expect((await env.supervisor().reports.list()).map((r) => r.key)).toEqual(expect.arrayContaining(["metering.readings_by_outcome", "metering.read_streaks"]));
    expect((await env.bare().reports.list()).map((r) => r.key).filter((k) => k.startsWith("metering."))).toEqual([]);
  });

  it("exports CSV for a registered metering report", async () => {
    const file = await env.admin.reports.export({ key: "metering.read_streaks", format: "csv", params: {} });
    expect(file.content).toContain("Visits without a reading");
    expect(file.rows).toBeGreaterThan(0);
  });
});
