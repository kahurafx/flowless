import { withTenant } from "@flowless/db";
import { addDays, todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { systemEnv } from "../../../kernel/action-env";
import { drainOutbox } from "../../../kernel/events";
import { jobs } from "../../../wiring";
import { runJobs } from "../../../kernel/jobs";
import { computeBalances, scheduleNrw, syncNrwExceptions } from "../index";
import { at, expectCode, FEB, setupNrwEnv, type NrwEnv } from "./test-support";

let env: NrwEnv;
beforeAll(async () => {
  env = await setupNrwEnv();
});
afterAll(() => env?.t.stop());

const compute = (dmaId: string, caller = env.admin) => caller.nrw.balance.compute({ dmaId, ...FEB });
const onlyRun = async (dmaId: string) => (await compute(dmaId)).balances[0]!;
const setting = async (key: string, value: unknown) => {
  const current = (await env.admin.config.list()).find((s) => s.key === key);
  await env.admin.config.set({ key, value, expectedVersion: current?.latestVersion ?? 0 });
};
const openExceptions = async (type?: string) =>
  (await env.admin.exceptions.list({ view: "active", ...(type ? { type: type as never } : {}) })).filter((e) => e.type.startsWith("NRW_"));

/** A DMA the way a utility has one: an inlet (1,000 units in February), an outlet (100), metered accounts and flat-rate accounts. */
async function fullDma() {
  const dma = await env.newDma("Kahawa");
  const inlet = await env.bulkMeter(dma, "inlet", 5_000);
  await env.readBulk(inlet.meter.id, 6_000, "2025-02-28"); // 1,000 in the window
  const outlet = await env.bulkMeter(dma, "outlet", 700, 4);
  await env.readBulk(outlet.meter.id, 800, "2025-02-28"); // 100
  const metered = [];
  for (const units of [200, 200, 100]) {
    const a = await env.newAccount(dma);
    await env.meterAccount(a);
    await env.billActual(a, units);
    metered.push(a);
  }
  const estimated = await env.newAccount(dma);
  await env.meterAccount(estimated);
  await env.billEstimate(estimated, 50);
  const flat = [await env.newAccount(dma, "kiosk"), await env.newAccount(dma, "kiosk")];
  return { dma, inlet, outlet, metered, estimated, flat };
}

describe("water balance of a DMA (R-01)", () => {
  it("nets inlet and outlet, adds actual, estimated and assumed consumption, and leaves the supply points out", async () => {
    const x = await fullDma();
    await setting("nrw.assumedConsumption", { unitsPerMonth: { kiosk: 30 } });
    await setting("nrw.coverage", { minimumShare: 0.5 });
    const { balances } = await compute(x.dma);
    const b = balances[0]!;
    // 4 metered + 2 flat customers; the two bulk meters' own points (kiosk accounts in the DMA) are not customers.
    expect(b).toMatchObject({
      dmaName: "Kahawa",
      windowFrom: FEB.from,
      windowTo: FEB.to,
      systemInputInlet: "1000.000",
      systemInputOutlet: "100.000",
      netInput: "900.000",
      billedMeteredActual: "500.000",
      billedEstimated: "50.000",
      billedAssumed: "60.000",
      billedAuthorisedTotal: "610.000",
      nrwVolume: "290.000",
      nrwPercent: "32.2222",
      accountsTotal: 6,
      accountsWithActualSpan: 3,
      accountsAssumed: 2,
      // Coverage counts the two assumed accounts; the estimated-only one still lowers it. The actual-only share is the second figure.
      coverageShare: "0.8333",
      actualShare: "0.5000",
      engineVersion: 4,
      coverageCountsAssumed: true,
      status: "ok",
      replayed: false,
    });
    expect(b.flags).not.toContain("assumption_heavy"); // 60 of 610 authorised
    expect(b.flags).toEqual(expect.arrayContaining(["estimated_billing", "assumed_consumption"]));
    const detail = await env.admin.nrw.balance.get({ id: b.id });
    expect(detail.inputs).toMatchObject({ billingLicensed: true, assumedByCategory: [{ code: "kiosk", accounts: 2, unitsPerMonth: 30, milli: 60_000 }] });
  });

  it("is idempotent: the same inputs are the same run, changed inputs append another, and the history keeps both", async () => {
    const x = await fullDma();
    await setting("nrw.coverage", { minimumShare: 0.1 });
    const first = await onlyRun(x.dma);
    const again = await onlyRun(x.dma);
    expect(again).toMatchObject({ id: first.id, replayed: true });
    const countRuns = async () => Number((await env.t.admin.execute<{ n: string }>(sql`select count(*)::text as n from nrw.balance_run where dma_id = ${x.dma}`))[0]!.n);
    expect(await countRuns()).toBe(1);
    // A late bill changes the inputs: a new snapshot, the old one is kept.
    const late = await env.newAccount(x.dma);
    await env.meterAccount(late);
    await env.billActual(late, 40);
    const next = await onlyRun(x.dma);
    expect(next.id).not.toBe(first.id);
    expect(next.replayed).toBe(false);
    expect(await countRuns()).toBe(2);
    expect(next.billedMeteredActual).not.toBe(first.billedMeteredActual);
    // list: the latest per DMA; history: one entry per window, the newest computation.
    expect((await env.admin.nrw.balance.list({})).filter((r) => r.dmaId === x.dma).map((r) => r.id)).toEqual([next.id]);
    expect((await env.admin.nrw.balance.history({ dmaId: x.dma })).map((r) => r.id)).toEqual([next.id]);
    // Published once per stored run, never for a replay.
    await drainOutbox(env.t.app, []);
    const events = await env.t.admin.execute<{ payload: { runId: string } }>(sql`select payload from kernel.outbox_event where type = 'nrw.balance_computed' and payload->>'dmaId' = ${x.dma}`);
    expect(events.map((e) => e.payload.runId).sort()).toEqual([first.id, next.id].sort());
  });

  it("audits the run", async () => {
    const x = await fullDma();
    const b = await onlyRun(x.dma);
    const rows = await env.t.admin.execute<{ action: string }>(sql`select action from kernel.audit_log where subject_id = ${b.id}`);
    expect(rows.map((r) => r.action)).toEqual(["nrw.balance_compute"]);
  });

  it("newest wins: a change and its undoing append two more runs, and the latest is the undone one, not the first", async () => {
    const x = await fullDma();
    await setting("nrw.coverage", { minimumShare: 0.5 });
    const first = await onlyRun(x.dma);
    await setting("nrw.coverage", { minimumShare: 0.6 });
    const second = await onlyRun(x.dma);
    expect(second.id).not.toBe(first.id);
    await setting("nrw.coverage", { minimumShare: 0.5 });
    const third = await onlyRun(x.dma);
    expect(third).toMatchObject({ replayed: false });
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    // Computing again with nothing changed adds nothing, and the list shows the newest.
    expect((await onlyRun(x.dma)).id).toBe(third.id);
    const rows = await env.t.admin.execute<{ n: string }>(sql`select count(*)::text n from nrw.balance_run where dma_id = ${x.dma} and window_from = ${FEB.from}`);
    expect(Number([...rows][0]!.n)).toBe(3);
    expect((await env.admin.nrw.balance.list({})).find((b) => b.dmaId === x.dma)?.id).toBe(third.id);
  });

  it("flags assumption_heavy above the configured share of billed authorised volume, and only then", async () => {
    const x = await fullDma();
    await setting("nrw.coverage", { minimumShare: 0.5, assumptionHeavyShare: 0.05 });
    expect((await onlyRun(x.dma)).flags).toContain("assumption_heavy"); // 60 of 610 is about 9.8 percent
    await setting("nrw.coverage", { minimumShare: 0.5, assumptionHeavyShare: 0.1 });
    expect((await onlyRun(x.dma)).flags).not.toContain("assumption_heavy");
  });

  it("flags low coverage and still shows the percent, and raises then resolves its exception", async () => {
    const x = await fullDma();
    await setting("nrw.coverage", { minimumShare: 0.9 });
    const b = await onlyRun(x.dma);
    expect(b).toMatchObject({ status: "low_coverage", coverageShare: "0.8333", actualShare: "0.5000" });
    expect(b.nrwPercent).not.toBeNull();
    expect(b.flags).toContain("low_coverage");
    const raised = (await openExceptions("NRW_LOW_COVERAGE")).filter((e) => e.title.includes("Kahawa"));
    expect(raised).toHaveLength(1);
    await setting("nrw.coverage", { minimumShare: 0.3 });
    expect((await onlyRun(x.dma)).status).toBe("ok");
    expect((await openExceptions("NRW_LOW_COVERAGE")).filter((e) => e.title.includes("Kahawa"))).toHaveLength(0);
  });

  it("reports a negative balance as it is, never clamped, with an exception that resolves when the balance is fixed", async () => {
    const dma = await env.newDma("Negative");
    const inlet = await env.bulkMeter(dma, "inlet", 100, 2);
    await env.readBulk(inlet.meter.id, 150, "2025-02-28"); // 50 units in
    const a = await env.newAccount(dma);
    await env.meterAccount(a);
    await env.billActual(a, 80);
    await setting("nrw.coverage", { minimumShare: 0 });
    const b = await onlyRun(dma);
    expect(b).toMatchObject({ status: "negative", netInput: "50.000", billedAuthorisedTotal: "80.000", nrwVolume: "-30.000", nrwPercent: "-60.0000" });
    expect(b.flags).toContain("negative_balance");
    expect((await openExceptions("NRW_NEGATIVE_BALANCE")).filter((e) => e.title.includes("Negative"))).toHaveLength(1);
    // A second inlet turns up and the figures add up.
    const second = await env.bulkMeter(dma, "inlet", 100, 4);
    await env.readBulk(second.meter.id, 200, "2025-02-28");
    const fixed = await onlyRun(dma);
    expect(fixed).toMatchObject({ status: "ok", netInput: "150.000", nrwVolume: "70.000" });
    expect((await openExceptions("NRW_NEGATIVE_BALANCE")).filter((e) => e.title.includes("Negative"))).toHaveLength(0);
  });

  it("is incomplete, with no percent, when a bulk meter has no reading for the window or the DMA has no bulk meter", async () => {
    const stale = await env.newDma("Stale");
    const meter = await env.bulkMeter(stale, "inlet", 100, 2); // read only before the window
    const a = await env.newAccount(stale);
    await env.meterAccount(a);
    await env.billActual(a, 10);
    const b = await onlyRun(stale);
    expect(b).toMatchObject({ status: "incomplete", nrwVolume: null, nrwPercent: null });
    expect(b.flags).toEqual(expect.arrayContaining(["bulk_incomplete", "bulk_stale"]));
    void meter;

    const none = await env.newDma("Bare");
    const c = await env.newAccount(none);
    await env.meterAccount(c);
    await env.billActual(c, 10);
    const bare = await onlyRun(none);
    expect(bare).toMatchObject({ status: "incomplete", nrwPercent: null, netInput: null });
    expect(bare.flags).toContain("no_bulk_meter");
    const info = (await openExceptions("NRW_NO_BULK_METER")).filter((e) => e.title.includes("Bare"));
    expect(info).toHaveLength(1);
    // Installing a bulk meter clears it.
    const inlet = await env.bulkMeter(none, "inlet", 100, 4);
    await env.readBulk(inlet.meter.id, 200, "2025-02-28");
    expect((await onlyRun(none)).status).not.toBe("incomplete");
    expect((await openExceptions("NRW_NO_BULK_METER")).filter((e) => e.title.includes("Bare"))).toHaveLength(0);
  });

  it("counts an inlet replaced inside the window together with its successor, and one inlet, not two", async () => {
    const dma = await env.newDma("Replaced");
    const old = await env.bulkMeter(dma, "inlet", 1_000);
    await env.readBulk(old.meter.id, 1_400, "2025-02-14");
    const next = (await env.admin.metering.meters.register({ serial: `NEW-${Math.random().toString(36).slice(2, 8)}`, dialDigits: 8, kind: "bulk", dmaId: dma, direction: "inlet" })).meter;
    await env.admin.metering.installations.replace({ oldMeterId: old.meter.id, newMeterId: next.id, replacedAt: at("2025-02-15"), reason: "Worn", finalReading: { value: 1_450 }, initialReading: { value: 0 } });
    await env.readBulk(next.id, 600, "2025-02-28");
    const a = await env.newAccount(dma);
    await env.meterAccount(a);
    await env.billActual(a, 500);
    await setting("nrw.coverage", { minimumShare: 0 });
    const b = await onlyRun(dma);
    // 1,000 to 1,450 over 14 to 15 Feb plus 0 to 600 after it: 450 + 600 = 1,050
    expect(b.status).toBe("ok");
    expect(b.systemInputInlet).toBe("1050.000");
    expect(b.flags).not.toContain("bulk_incomplete");
  });

  it("works without GIS, and says so when Billing or Tariffs are not licensed", async () => {
    // Organization A has no GIS at all (see the environment): every test above ran. D has no Billing or Tariffs.
    const caller = env.noBilling();
    const sch = await caller.hierarchy.createArea({ level: "scheme", code: "SX", name: "Scheme X" });
    const area = await caller.hierarchy.createArea({ level: "dma", code: "DX", name: "No billing", parentId: sch.id });
    const customer = await caller.accounts.customers.create({ type: "person", name: "Someone" });
    const account = await caller.accounts.create({ customerId: customer.id });
    await caller.accounts.servicePoints.create({ accountId: account.id, address: "Plot", dmaId: area.id });
    const b = (await caller.nrw.balance.compute({ dmaId: area.id, ...FEB })).balances[0]!;
    expect(b).toMatchObject({ status: "incomplete", nrwPercent: null });
    expect(b.flags).toEqual(expect.arrayContaining(["billing_unlicensed", "no_bulk_meter"]));
  });
});

describe("tenants, permissions and scope", () => {
  it("keeps one organization's balances from another", async () => {
    const x = await fullDma();
    const b = await onlyRun(x.dma);
    expect(await env.outsider().nrw.balance.list({})).toEqual([]);
    await expectCode(env.outsider().nrw.balance.get({ id: b.id }), "NOT_FOUND");
    await expectCode(env.outsider().nrw.balance.compute({ dmaId: x.dma, ...FEB }), "NOT_FOUND");
    expect(await env.outsider().nrw.balance.history({ dmaId: x.dma })).toEqual([]);
    await expectCode(env.bare().nrw.balance.list({}), "NOT_FOUND", /licensed/i); // NRW not licensed there
  });

  it("needs nrw:read to read and nrw:run to compute", async () => {
    const x = await fullDma();
    await expectCode(env.clerk().nrw.balance.list({}), "FORBIDDEN");
    await expectCode(env.accountant().nrw.balance.compute({ dmaId: x.dma, ...FEB }), "FORBIDDEN");
    await env.accountant().nrw.balance.list({});
  });

  it("applies a limited member's area scope to every procedure, and a route-only scope sees nothing", async () => {
    const one = await fullDma();
    const two = await fullDma();
    const run1 = await onlyRun(one.dma);
    const run2 = await onlyRun(two.dma);
    await env.admin.access.setScope({ userId: env.members.limited.userId, areaIds: [one.dma], routeIds: [] });
    await env.admin.access.setScope({ userId: env.members.routeOnly.userId, areaIds: [], routeIds: [env.route.id] });
    // The accountant role cannot compute; give the limited member the permission.
    await env.admin.access.grant({ userId: env.members.limited.userId, permission: "nrw:run" });
    const limited = env.limited();
    expect((await limited.nrw.balance.list({})).map((r) => r.id)).toEqual([run1.id]);
    await expectCode(limited.nrw.balance.get({ id: run2.id }), "NOT_FOUND");
    expect(await limited.nrw.balance.history({ dmaId: two.dma })).toEqual([]);
    await expectCode(limited.nrw.balance.compute({ dmaId: two.dma, ...FEB }), "NOT_FOUND");
    const all = await limited.nrw.balance.compute(FEB);
    expect(all.balances.map((b) => b.dmaId)).toEqual([one.dma]);
    expect(await env.routeOnly().nrw.balance.list({})).toEqual([]);
  });
});

describe("window, exceptions and the daily job", () => {
  it("refuses a bad window", async () => {
    const x = await fullDma();
    await expectCode(env.admin.nrw.balance.compute({ dmaId: x.dma, from: "2025-02-10", to: "2025-02-01" }), "BAD_REQUEST");
    await expectCode(env.admin.nrw.balance.compute({ dmaId: x.dma, from: "2025-02-10" }), "BAD_REQUEST");
    await expectCode(env.admin.nrw.balance.compute({ dmaId: x.dma, from: "2025-01-01", to: "2026-02-10" }), "BAD_REQUEST", /366/);
    await expectCode(env.admin.nrw.balance.compute({ dmaId: x.dma, from: "2025-01-01", to: "2999-01-01" }), "BAD_REQUEST");
  });

  it("raises an overdue bulk reading from Metering's schedule and resolves it when the meter is read", async () => {
    const dma = await env.newDma("Scheduled");
    const inlet = await env.bulkMeter(dma, "inlet", 100, 2);
    await setting("metering.bulk_schedules", { schedules: [{ dmaId: dma, everyDays: 30, startDate: "2025-01-01" }] });
    const today = todayIn("Africa/Nairobi");
    // Last read at 00:30 on 1 March in Nairobi, which is February in UTC: the item names the organization's date.
    await env.admin.metering.readings.record({ meterId: inlet.meter.id, value: 150, readAt: new Date("2026-02-28T21:30:00Z"), source: "technician" });
    const run = () => withTenant(env.t.app, env.orgA, (tx) => syncNrwExceptions(systemEnv(tx, env.orgA), today));
    await run();
    const raised = (await openExceptions("NRW_BULK_READING_MISSING")).filter((e) => e.detail.includes("Scheduled"));
    expect(raised).toHaveLength(1);
    expect(raised[0]!.detail).toContain("last read 2026-03-01");
    expect(raised[0]!.raisedAt).toBeInstanceOf(Date);
    // Running it again counts nothing new.
    expect((await run()).raised).toBe(0);
    await env.readBulk(inlet.meter.id, 200, addDays(today, -1));
    await run();
    expect((await openExceptions("NRW_BULK_READING_MISSING")).filter((e) => e.detail.includes("Scheduled"))).toHaveLength(0);
  });

  it("computes on the schedule once a day, stores a balance only when the inputs changed, and fails visibly", async () => {
    await setting("nrw.schedule", { mode: "on_new_readings", dayOfMonth: 2 });
    const now = new Date("2026-03-15T09:00:00Z");
    expect(await scheduleNrw(env.t.app, now)).toBeGreaterThanOrEqual(1);
    expect(await scheduleNrw(env.t.app, now)).toBe(0); // one job per organization and day
    const ran = await runJobs(env.t.app, jobs, { batch: 20 });
    expect(ran.failed).toBe(0);
    const stored = await env.t.admin.execute<{ n: string }>(sql`select count(*)::text as n from nrw.balance_run where trigger = 'schedule' and organization_id = ${env.orgA}`);
    expect(Number(stored[0]!.n)).toBeGreaterThan(0);
    // Tomorrow with nothing changed adds no balance.
    const tomorrow = new Date("2026-03-16T09:00:00Z");
    const before = Number(stored[0]!.n);
    await scheduleNrw(env.t.app, tomorrow);
    await runJobs(env.t.app, jobs, { batch: 20 });
    const after = await env.t.admin.execute<{ n: string }>(sql`select count(*)::text as n from nrw.balance_run where trigger = 'schedule' and organization_id = ${env.orgA}`);
    expect(Number(after[0]!.n)).toBe(before);
  });

  it("a manual run of one DMA does not stop the scheduled monthly compute", async () => {
    await setting("nrw.schedule", { mode: "monthly", dayOfMonth: 2 });
    const dma = await env.newDma("Manual only");
    await env.admin.nrw.balance.compute({ dmaId: dma, from: "2026-03-01", to: "2026-03-31" });
    expect(await scheduleNrw(env.t.app, new Date("2026-04-15T09:00:00Z"))).toBeGreaterThanOrEqual(1);
    const job = await env.t.admin.execute<{ payload: { compute: boolean } }>(sql`select payload from kernel.job where type = 'nrw.compute' and organization_id = ${env.orgA} order by created_at desc limit 1`);
    expect(job[0]!.payload.compute).toBe(true);
  });

  it("gives the NRW exceptions to the owner chosen in nrw.schedule", async () => {
    const member = await env.t.admin.execute<{ user_id: string }>(sql`select user_id from auth.member where organization_id = ${env.orgA} limit 1`);
    const userId = member[0]!.user_id;
    await setting("nrw.schedule", { mode: "monthly", dayOfMonth: 2, ownerUserId: userId });
    const dma = await env.newDma("Owned");
    await env.newAccount(dma);
    await compute(dma); // accounts, no bulk meter: NRW_NO_BULK_METER
    const mine = (await openExceptions("NRW_NO_BULK_METER")).filter((e) => e.title.includes("Owned"));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.ownerUserId).toBe(userId);
    await setting("nrw.schedule", { mode: "monthly", dayOfMonth: 2 });
  });

  it("computes nothing by itself when the schedule is off, but keeps the exceptions current", async () => {
    await setting("nrw.schedule", { mode: "off", dayOfMonth: 2 });
    const later = new Date(Date.now() + 3 * 86_400_000);
    await scheduleNrw(env.t.app, later);
    const job = await env.t.admin.execute<{ payload: { compute: boolean } }>(sql`select payload from kernel.job where type = 'nrw.compute' and organization_id = ${env.orgA} order by created_at desc limit 1`);
    expect(job[0]!.payload.compute).toBe(false);
  });

  it("computeBalances without a window uses the previous calendar month", async () => {
    const dma = await env.newDma("Default window");
    const done = await withTenant(env.t.app, env.orgA, (tx) => computeBalances(systemEnv(tx, env.orgA), { dmaIds: [dma], trigger: "schedule", today: "2025-03-14" }));
    expect(done.window).toEqual({ from: "2025-02-01", to: "2025-02-28" });
  });
});
