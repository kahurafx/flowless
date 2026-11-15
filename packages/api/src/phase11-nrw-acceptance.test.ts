import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drainOutbox } from "./kernel/events";
import { runJobs } from "./kernel/jobs";
import { scheduleNrw } from "./modules/nrw";
import { at, expectCode, FEB, setupNrwEnv, type NrwEnv } from "./modules/nrw/test/test-support";
import { consumers, jobs } from "./wiring";

/*
 * Phase 11 NRW acceptance (docs/build-plan.md -> Phase 11 "NRW acceptance"), end to end across Metering, Accounts, Billing and NRW
 * through their published interfaces (the bulk meters and readings, the accounts and bills are made through each module's own
 * procedures; the balance reads them only through the published functions). What other files already prove is referenced, not repeated:
 *
 *  R-01 water balance of a DMA
 *    (a) inlet minus outlet netting; billed authorised = actual + estimated + assumed; NRW volume and percent; coverage
 *    (b) low coverage still shows the percent but is flagged; an incomplete window states no percent
 *    (d) a replacement meter keeps its DMA and direction, and one measuring point counts once
 *    (e) the scheduled compute is idempotent and a changed input appends another run
 *    modules/nrw/test/balance.test.ts: the property tests, supply points left out, multi-DMA accounts, the job's failure path
 *  R-02 loss components
 *    (c) unavailable is never 0, real losses are the remainder, assessed units, a negative real loss
 *    modules/nrw/loss-engine.test.ts: the pure rules and the property that the components add up
 *  K-03, tenants, NF-31, X-01 and exceptions
 *    (f) exceptions raised with an owner and resolved by themselves, (g) scope and tenants, (h) NRW without GIS, an unlicensed NRW,
 *    (i) the report `nrw.balance_by_dma`
 */

let env: NrwEnv;
beforeAll(async () => {
  env = await setupNrwEnv();
});
afterAll(() => env?.t.stop());

const setting = async (key: string, value: unknown) => {
  const current = (await env.admin.config.list()).find((s) => s.key === key);
  await env.admin.config.set({ key, value, expectedVersion: current?.latestVersion ?? 0 });
};
const assume = (meter: number | null, data: number | null) => setting("nrw.lossAssumptions", { meterUnderRegistrationPercent: meter, dataHandlingErrorPercent: data });
const compute = async (dmaId: string, caller = env.admin) => (await caller.nrw.balance.compute({ dmaId, ...FEB })).balances[0]!;
const comp = (b: { components: { code: string }[] }, code: string) => b.components.find((c) => c.code === code)! as { code: string; volume: string | null; status: string; detail: Record<string, unknown> };
const openExceptions = async (type: string, name: string) => (await env.admin.exceptions.list({ view: "active", type: type as never })).filter((e) => e.title.includes(name));
const sum = (values: (string | null)[]) => values.reduce((total, v) => total + (v === null ? 0 : Math.round(Number(v) * 1000)), 0);

/** A DMA with an inlet (1,000 in February) and an outlet (100) to a neighbour, three metered customers billed 500, one estimated at 50, two flat-rate kiosks. */
async function dmaWithEverything(name: string) {
  const dma = await env.newDma(name);
  const inlet = await env.bulkMeter(dma, "inlet", 5_000);
  await env.readBulk(inlet.meter.id, 6_000, "2025-02-28");
  const outlet = await env.bulkMeter(dma, "outlet", 700, 4);
  await env.readBulk(outlet.meter.id, 800, "2025-02-28");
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
  const kiosks = [await env.newAccount(dma, "kiosk"), await env.newAccount(dma, "kiosk")];
  return { dma, inlet, outlet, metered, estimated, kiosks };
}

async function openCase(a: { accountId: string; servicePointId: string }, data: Record<string, unknown> | undefined, when = "2025-02-15") {
  const id = randomUUID();
  await env.admin.billing.cases.open({ id, kind: "illegal_consumption", accountId: a.accountId, servicePointId: a.servicePointId, title: "Bypass found", ...(data ? { data } : {}) });
  await env.t.admin.execute(sql`update billing.revenue_case set created_at = ${`${when}T08:00:00Z`}::timestamptz where case_id = ${id}`);
  return id;
}

describe("R-01: the water balance of a DMA, from Metering, Accounts and Billing", () => {
  it("(a) nets inlet and outlet, adds actual, estimated and assumed consumption, and states NRW volume, percent and coverage", async () => {
    await setting("nrw.assumedConsumption", { unitsPerMonth: { kiosk: 30 } });
    await setting("nrw.coverage", { minimumShare: 0.5 });
    await assume(null, null);
    const x = await dmaWithEverything("Net");
    const b = await compute(x.dma);
    expect(b).toMatchObject({
      systemInputInlet: "1000.000",
      systemInputOutlet: "100.000",
      netInput: "900.000", // inlet minus outlet
      billedMeteredActual: "500.000",
      billedEstimated: "50.000",
      billedAssumed: "60.000", // two kiosks at 30 units a month
      billedAuthorisedTotal: "610.000",
      nrwVolume: "290.000",
      nrwPercent: "32.2222",
      accountsTotal: 6, // the bulk meters' own supply points are not customers
      accountsWithActualSpan: 3,
      accountsAssumed: 2,
      // Coverage counts the two assumed kiosks (5 of 6); the estimated-only account still lowers it. Actual bills alone: 3 of 6.
      coverageShare: "0.8333",
      actualShare: "0.5000",
      status: "ok",
    });
    expect(b.flags).toEqual(expect.arrayContaining(["estimated_billing", "assumed_consumption"]));
    // The outlet is one measuring point and the inlet another: removing the outlet's readings from the window would raise the net input.
    const detail = await env.admin.nrw.balance.get({ id: b.id });
    expect(detail.inputs).toMatchObject({ billingLicensed: true, assumedByCategory: [{ code: "kiosk", accounts: 2, unitsPerMonth: 30, milli: 60_000 }] });
  });

  it("(b) shows the percent but flags low coverage, and says nothing where the window cannot be measured", async () => {
    await setting("nrw.coverage", { minimumShare: 0.9 });
    const x = await dmaWithEverything("Thin");
    const low = await compute(x.dma);
    expect(low).toMatchObject({ status: "low_coverage", coverageShare: "0.8333", actualShare: "0.5000" }); // 5 of 6 covered, below 0.9
    expect(low.nrwPercent).not.toBeNull();
    expect(low.flags).toContain("low_coverage");
    expect(await openExceptions("NRW_LOW_COVERAGE", "Thin")).toHaveLength(1);

    // A bulk meter with no reading in the window: incomplete, no percent, never an invented zero.
    const stale = await env.newDma("Unread");
    await env.bulkMeter(stale, "inlet", 100, 2);
    const a = await env.newAccount(stale);
    await env.meterAccount(a);
    await env.billActual(a, 10);
    const incomplete = await compute(stale);
    expect(incomplete).toMatchObject({ status: "incomplete", nrwVolume: null, nrwPercent: null });
    expect(incomplete.flags).toEqual(expect.arrayContaining(["bulk_incomplete", "bulk_stale"]));
    // No bulk meter at all.
    const bare = await env.newDma("Unmetered");
    const c = await env.newAccount(bare);
    await env.meterAccount(c);
    await env.billActual(c, 10);
    expect(await compute(bare)).toMatchObject({ status: "incomplete", nrwPercent: null, flags: expect.arrayContaining(["no_bulk_meter"]) });
    await setting("nrw.coverage", { minimumShare: 0.5 });
  });

  it("(d) a replacement meter keeps its DMA and direction, and the old and new meter are one measuring point", async () => {
    const dma = await env.newDma("Swap");
    const other = await env.newDma("Elsewhere");
    const old = await env.bulkMeter(dma, "inlet", 1_000);
    await env.readBulk(old.meter.id, 1_400, "2025-02-14");
    const reg = async (over: Record<string, unknown>) => (await env.admin.metering.meters.register({ serial: `SW-${randomUUID().slice(0, 6)}`, dialDigits: 8, ...over } as never)).meter;
    const replace = (newMeterId: string) =>
      env.admin.metering.installations.replace({ oldMeterId: old.meter.id, newMeterId, replacedAt: at("2025-02-15"), reason: "Worn", finalReading: { value: 1_450 }, initialReading: { value: 0 } });
    // A successor in another DMA, or the other direction, would make a bulk volume silently disappear: refused.
    await expectCode(replace((await reg({ kind: "bulk", dmaId: other, direction: "inlet" })).id), "PRECONDITION_FAILED", /same kind, DMA and direction/);
    await expectCode(replace((await reg({ kind: "bulk", dmaId: dma, direction: "outlet" })).id), "PRECONDITION_FAILED", /same kind, DMA and direction/);
    const next = await reg({ kind: "bulk", dmaId: dma, direction: "inlet" });
    await replace(next.id);
    await env.readBulk(next.id, 600, "2025-02-28");
    const a = await env.newAccount(dma);
    await env.meterAccount(a);
    await env.billActual(a, 200); // not 500: a jump that size is held by validation, so nothing would be billed and the balance would not net
    await setting("nrw.coverage", { minimumShare: 0 });
    const b = await compute(dma);
    // 1,000 to 1,450 up to the swap plus 0 to 600 after it: 450 + 600 = 1,050, one inlet and not two.
    expect(b).toMatchObject({ status: "ok", systemInputInlet: "1050.000", nrwVolume: "850.000" });
    expect(b.flags).not.toContain("bulk_incomplete");
    await setting("nrw.coverage", { minimumShare: 0.5 });
  });

  it("(e) the scheduled compute is idempotent: the same inputs are not stored twice, a late bill appends another run", async () => {
    await setting("nrw.coverage", { minimumShare: 0.5 });
    await setting("nrw.schedule", { mode: "on_new_readings", dayOfMonth: 2 });
    const x = await dmaWithEverything("Scheduled");
    const stored = async () => Number((await env.t.admin.execute<{ n: string }>(sql`select count(*)::text as n from nrw.balance_run where dma_id = ${x.dma} and trigger = 'schedule'`))[0]!.n);
    const pass = async (day: string) => {
      await scheduleNrw(env.t.app, new Date(`${day}T09:00:00Z`));
      const ran = await runJobs(env.t.app, jobs, { batch: 50 });
      expect(ran.failed).toBe(0);
    };
    await pass("2025-03-15"); // the previous calendar month is February 2025
    expect(await stored()).toBe(1);
    expect(await scheduleNrw(env.t.app, new Date("2025-03-15T10:00:00Z"))).toBe(0); // one job per organization and day
    await pass("2025-03-16");
    expect(await stored()).toBe(1); // nothing changed: nothing stored
    const late = await env.newAccount(x.dma);
    await env.meterAccount(late);
    await env.billActual(late, 40);
    await pass("2025-03-17");
    expect(await stored()).toBe(2); // the late bill is another snapshot, the first is kept
    const history = await env.admin.nrw.balance.history({ dmaId: x.dma });
    expect(history).toHaveLength(1); // one entry per window: the newest computation
    expect(history[0]!.billedMeteredActual).toBe("540.000");
    await setting("nrw.schedule", { mode: "monthly", dayOfMonth: 2 });
  });
});

describe("R-02: loss components", () => {
  it("(c) shows what is unavailable as unavailable and never as 0, and real losses are the remainder", async () => {
    await assume(null, null);
    const x = await dmaWithEverything("Unknown");
    const none = await compute(x.dma);
    for (const code of ["unauthorised_consumption", "meter_inaccuracy", "data_handling", "unbilled_metered"]) {
      expect(comp(none, code)).toMatchObject({ status: "unavailable", volume: null });
    }
    expect(comp(none, "real_losses")).toMatchObject({ status: "estimated", volume: none.nrwVolume });

    // An assumption set, and cases: one with assessed units alone is a volume, a second without them makes it a count.
    await assume(2, 1);
    await openCase(x.metered[0]!, { assessedUnits: 30 });
    const measured = await compute(x.dma);
    expect(comp(measured, "unauthorised_consumption")).toMatchObject({ status: "estimated", volume: "30.000" });
    expect(comp(measured, "meter_inaccuracy")).toMatchObject({ status: "assumed", volume: "10.000" }); // 2% of the 500 actual
    expect(comp(measured, "data_handling")).toMatchObject({ status: "assumed", volume: "6.100" }); // 1% of the 610 authorised
    expect(comp(measured, "unbilled_metered")).toMatchObject({ status: "unavailable", volume: null }); // Billing publishes no read of it
    // Real losses: 290 - 30 - 10 - 6.1.
    expect(comp(measured, "real_losses").volume).toBe("243.900");
    expect(sum(measured.components.map((c) => c.volume))).toBe(sum([measured.nrwVolume]));

    await openCase(x.metered[1]!, undefined);
    const counted = await compute(x.dma);
    expect(comp(counted, "unauthorised_consumption")).toMatchObject({ status: "unavailable", volume: null, detail: { cases: 2, casesWithoutVolume: 1 } });
    expect(comp(counted, "real_losses").volume).toBe("273.900"); // 290 - 10 - 6.1: the case without units is not guessed
  });

  it("(c) keeps a negative real loss negative, flags it, raises an exception and resolves it when the assumptions are fixed", async () => {
    await assume(50, 100); // 250 + 610 against an NRW of 290
    const x = await dmaWithEverything("Over");
    const run = await compute(x.dma);
    expect(comp(run, "real_losses")).toMatchObject({ volume: "-570.000", detail: { negative: true } });
    expect(run.flags).toContain("negative_real_loss");
    expect(run.status).toBe("ok"); // the balance is fine; the assumptions are what is wrong
    expect(await openExceptions("NRW_NEGATIVE_REAL_LOSS", "Over")).toHaveLength(1);
    await assume(2, null);
    const fixed = await compute(x.dma);
    expect(fixed.flags).not.toContain("negative_real_loss");
    expect(await openExceptions("NRW_NEGATIVE_REAL_LOSS", "Over")).toHaveLength(0);
  });

  it("(c) keeps a negative balance as it is (billing above the inlet), never clamped", async () => {
    await assume(null, null);
    const dma = await env.newDma("Below");
    const inlet = await env.bulkMeter(dma, "inlet", 100, 2);
    await env.readBulk(inlet.meter.id, 150, "2025-02-28");
    const a = await env.newAccount(dma);
    await env.meterAccount(a);
    await env.billActual(a, 80);
    await setting("nrw.coverage", { minimumShare: 0 });
    const b = await compute(dma);
    expect(b).toMatchObject({ status: "negative", nrwVolume: "-30.000", nrwPercent: "-60.0000" });
    expect(comp(b, "real_losses").volume).toBe("-30.000");
    await setting("nrw.coverage", { minimumShare: 0.5 });
  });
});

describe("exceptions, K-03 scope and tenants", () => {
  it("(f) raises each exception with the owner chosen in nrw.schedule and resolves it when the condition clears", async () => {
    const owner = env.members.admin.userId;
    await setting("nrw.schedule", { mode: "monthly", dayOfMonth: 2, ownerUserId: owner });
    const dma = await env.newDma("Owned");
    const a = await env.newAccount(dma);
    await env.meterAccount(a);
    await env.billActual(a, 10);
    await compute(dma); // accounts and no inlet
    const raised = await openExceptions("NRW_NO_BULK_METER", "Owned");
    expect(raised).toHaveLength(1);
    expect(raised[0]!.ownerUserId).toBe(owner);
    expect(raised[0]!.raisedAt).toBeInstanceOf(Date);
    const inlet = await env.bulkMeter(dma, "inlet", 100, 4);
    await env.readBulk(inlet.meter.id, 200, "2025-02-28");
    await compute(dma);
    expect(await openExceptions("NRW_NO_BULK_METER", "Owned")).toHaveLength(0);

    // A balance below the billing: NRW_NEGATIVE_BALANCE, resolved when a second inlet turns up.
    const low = await env.newDma("Short");
    const meter = await env.bulkMeter(low, "inlet", 100, 2);
    await env.readBulk(meter.meter.id, 150, "2025-02-28");
    const b = await env.newAccount(low);
    await env.meterAccount(b);
    await env.billActual(b, 80);
    await setting("nrw.coverage", { minimumShare: 0 });
    await compute(low);
    expect(await openExceptions("NRW_NEGATIVE_BALANCE", "Short")).toHaveLength(1);
    const second = await env.bulkMeter(low, "inlet", 100, 4);
    await env.readBulk(second.meter.id, 200, "2025-02-28");
    expect((await compute(low)).status).toBe("ok");
    expect(await openExceptions("NRW_NEGATIVE_BALANCE", "Short")).toHaveLength(0);
    await setting("nrw.coverage", { minimumShare: 0.5 });
    await setting("nrw.schedule", { mode: "monthly", dayOfMonth: 2 });
  });

  it("(g) applies a limited member's area scope everywhere, and keeps one organization's balances from another", async () => {
    const one = await dmaWithEverything("Scope one");
    const two = await dmaWithEverything("Scope two");
    const run1 = await compute(one.dma);
    const run2 = await compute(two.dma);
    await env.admin.access.setScope({ userId: env.members.limited.userId, areaIds: [one.dma], routeIds: [] });
    await env.admin.access.setScope({ userId: env.members.routeOnly.userId, areaIds: [], routeIds: [env.route.id] });
    await env.admin.access.grant({ userId: env.members.limited.userId, permission: "nrw:run" });
    const limited = env.limited();
    expect((await limited.nrw.balance.list({})).map((r) => r.id)).toEqual([run1.id]);
    await expectCode(limited.nrw.balance.get({ id: run2.id }), "NOT_FOUND");
    await expectCode(limited.nrw.balance.components({ id: run2.id }), "NOT_FOUND");
    await expectCode(limited.nrw.balance.compute({ dmaId: two.dma, ...FEB }), "NOT_FOUND");
    expect(await env.routeOnly().nrw.balance.list({})).toEqual([]);
    // Another organization sees none of it, and cannot compute for it.
    expect(await env.outsider().nrw.balance.list({})).toEqual([]);
    await expectCode(env.outsider().nrw.balance.get({ id: run1.id }), "NOT_FOUND");
    await expectCode(env.outsider().nrw.balance.components({ id: run1.id }), "NOT_FOUND");
    await expectCode(env.outsider().nrw.balance.compute({ dmaId: one.dma, ...FEB }), "NOT_FOUND");
    // Permissions: reading needs nrw:read, computing needs nrw:run.
    await expectCode(env.clerk().nrw.balance.list({}), "FORBIDDEN");
    await expectCode(env.accountant().nrw.balance.compute({ dmaId: one.dma, ...FEB }), "FORBIDDEN");
    expect((await env.accountant().nrw.balance.list({})).length).toBeGreaterThan(1);
  });
});

describe("NF-31: licences", () => {
  it("(h) NRW works without GIS: the DMAs are kernel areas, and Metering is the only module it needs", async () => {
    expect(await env.admin.entitlements.list()).not.toContain("gis");
    const x = await dmaWithEverything("No GIS");
    expect(await compute(x.dma)).toMatchObject({ status: "ok" });
    // Organization D has neither GIS, Billing nor Tariffs: the balance is incomplete and says why, it does not fail.
    const caller = env.noBilling();
    const scheme = await caller.hierarchy.createArea({ level: "scheme", code: "SD", name: "Scheme D" });
    const area = await caller.hierarchy.createArea({ level: "dma", code: "DD", name: "No billing", parentId: scheme.id });
    const customer = await caller.accounts.customers.create({ type: "person", name: "Someone" });
    const account = await caller.accounts.create({ customerId: customer.id });
    await caller.accounts.servicePoints.create({ accountId: account.id, address: "Plot", dmaId: area.id });
    const b = (await caller.nrw.balance.compute({ dmaId: area.id, ...FEB })).balances[0]!;
    expect(b).toMatchObject({ status: "incomplete", nrwPercent: null });
    expect(b.flags).toEqual(expect.arrayContaining(["billing_unlicensed", "no_bulk_meter"]));
  });

  it("(h) an organization without NRW breaks nothing: its modules work, NRW is not found, nothing is scheduled for it", async () => {
    const caller = env.bare(); // Accounts, Tariffs, Billing and Metering, no NRW
    await expectCode(caller.nrw.balance.list({}), "NOT_FOUND", /licensed/i);
    await expectCode(caller.nrw.balance.compute(FEB), "NOT_FOUND", /licensed/i);
    // Metering still takes a bulk meter with its direction, and Accounts and Billing work as before.
    const scheme = await caller.hierarchy.createArea({ level: "scheme", code: "SC", name: "Scheme C" });
    const dma = await caller.hierarchy.createArea({ level: "dma", code: "DC", name: "DMA C", parentId: scheme.id });
    const meter = (await caller.metering.meters.register({ serial: `C-${randomUUID().slice(0, 6)}`, dialDigits: 8, kind: "bulk", dmaId: dma.id, direction: "inlet" })).meter;
    expect(meter.id).toBeTruthy();
    const customer = await caller.accounts.customers.create({ type: "person", name: "Still works" });
    expect((await caller.accounts.create({ customerId: customer.id })).id).toBeTruthy();
    // The scheduler's finder lists organizations licensed for NRW only.
    await scheduleNrw(env.t.app, new Date("2025-04-15T09:00:00Z"));
    await drainOutbox(env.t.app, consumers);
    const forC = await env.t.admin.execute<{ n: string }>(sql`select count(*)::text as n from kernel.job where type = 'nrw.compute' and organization_id = ${env.orgC}`);
    expect(Number(forC[0]!.n)).toBe(0);
    const stored = await env.t.admin.execute<{ n: string }>(sql`select count(*)::text as n from nrw.balance_run where organization_id = ${env.orgC}`);
    expect(Number(stored[0]!.n)).toBe(0);
  });
});

describe("X-01, X-03: the report nrw.balance_by_dma", () => {
  it("(i) returns one row per DMA with the loss components as columns, an empty cell where unavailable", async () => {
    await assume(2, null);
    const x = await dmaWithEverything("Report");
    const b = await compute(x.dma);
    const run = await env.admin.reports.run({ key: "nrw.balance_by_dma", params: { dmaId: x.dma, windowFrom: FEB.from, windowTo: FEB.to } });
    expect(run.rows).toHaveLength(1);
    expect(run.rows[0]).toMatchObject({ dma: "Report", status: "ok", netInput: "900.000", nrwVolume: b.nrwVolume, windowFrom: FEB.from, windowTo: FEB.to, unauthorised: null });
    expect(String(run.rows[0]!["nrwPercent"])).toBe("32.2222");
    const all = await env.admin.reports.run({ key: "nrw.balance_by_dma", params: {} });
    expect(all.rows.length).toBeGreaterThan(1);
    const csv = await env.admin.reports.export({ key: "nrw.balance_by_dma", params: { dmaId: x.dma }, format: "csv" });
    expect(csv.content).toContain("Report");
    expect(csv.content).toContain("290.000");
    await expectCode(env.clerk().reports.run({ key: "nrw.balance_by_dma", params: {} }), "FORBIDDEN");
    await expectCode(env.bare().reports.run({ key: "nrw.balance_by_dma", params: {} }), "NOT_FOUND");
  });
});
