import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { expectCode, FEB, setupNrwEnv, type NrwEnv } from "./test-support";

let env: NrwEnv;
beforeAll(async () => {
  env = await setupNrwEnv();
  await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "billing", "metering", "nrw", "work-orders", "gis"]);
});
afterAll(() => env?.t.stop());

const setting = async (key: string, value: unknown) => {
  const current = (await env.admin.config.list()).find((s) => s.key === key);
  await env.admin.config.set({ key, value, expectedVersion: current?.latestVersion ?? 0 });
};
const assume = (meter: number | null, data: number | null) => setting("nrw.lossAssumptions", { meterUnderRegistrationPercent: meter, dataHandlingErrorPercent: data });
const compute = (dmaId: string) => env.admin.nrw.balance.compute({ dmaId, ...FEB });
const comp = (b: { components: { code: string }[] }, code: string) => b.components.find((c) => c.code === code)! as { code: string; volume: string | null; status: string; source: string; detail: Record<string, unknown> };
const openExceptions = async (type: string) => (await env.admin.exceptions.list({ view: "active", type: type as never })).filter((e) => e.type.startsWith("NRW_"));

/** 1,000 units in, three metered customers billed 500: NRW 500. */
async function dmaWithNrw(name: string) {
  const dma = await env.newDma(name);
  const inlet = await env.bulkMeter(dma, "inlet", 5_000);
  await env.readBulk(inlet.meter.id, 6_000, "2025-02-28");
  const accounts = [];
  for (const units of [200, 200, 100]) {
    const a = await env.newAccount(dma);
    await env.meterAccount(a);
    await env.billActual(a, units);
    accounts.push(a);
  }
  return { dma, accounts };
}

const dateCase = (caseId: string, when: string) => env.t.admin.execute(sql`update billing.revenue_case set created_at = ${`${when}T08:00:00Z`}::timestamptz where case_id = ${caseId}`);
async function openCase(a: { accountId: string; servicePointId: string }, data: Record<string, unknown> | undefined, when = "2025-02-15", kind: "illegal_consumption" | "terminated_but_consuming" = "illegal_consumption") {
  const id = randomUUID();
  await env.admin.billing.cases.open({ id, kind, accountId: a.accountId, servicePointId: a.servicePointId, title: "Bypass found", ...(data ? { data } : {}) });
  await dateCase(id, when);
  return id;
}
async function job(kind: string, over: { areaId?: string; assetId?: string; when?: string; completed?: boolean; finding?: string }) {
  const id = randomUUID();
  const when = `${over.when ?? "2025-02-12"}T08:00:00Z`;
  await env.t.admin.execute(sql`
    insert into work_orders.work_order (id, organization_id, code, title, kind, status, due_at, area_id, asset_module, asset_id, created_by_user_id, created_at, completed_at)
    values (${id}, ${env.orgA}, ${`WO-${id.slice(0, 8)}`}, ${kind}, ${kind}, ${over.completed ? "completed" : "pending"}, ${when}::timestamptz, ${over.areaId ?? null}, ${over.assetId ? "accounts" : null}, ${over.assetId ?? null}, ${env.members.admin.userId}, ${when}::timestamptz, ${over.completed ? when : null}::timestamptz)`);
  if (over.finding) {
    await env.t.admin.execute(sql`
      insert into work_orders.work_order_capture (id, organization_id, work_order_id, kind, data, captured_by_user_id, captured_at)
      values (${randomUUID()}, ${env.orgA}, ${id}, ${kind}, ${JSON.stringify({ finding: over.finding, notes: "x" })}::jsonb, ${env.members.admin.userId}, ${when}::timestamptz)`);
  }
  return id;
}

describe("loss components (R-02)", () => {
  it("shows every component unavailable when nothing is set, and real losses are the whole NRW volume", async () => {
    await assume(null, null);
    const x = await dmaWithNrw("NoData");
    const b = (await compute(x.dma)).balances[0]!;
    expect(b).toMatchObject({ status: "ok", nrwVolume: "500.000" });
    expect(b.components.map((c) => c.code)).toEqual(["unauthorised_consumption", "meter_inaccuracy", "data_handling", "unbilled_metered", "real_losses"]);
    for (const code of ["unauthorised_consumption", "meter_inaccuracy", "data_handling", "unbilled_metered"]) expect(comp(b, code)).toMatchObject({ status: "unavailable", volume: null });
    expect(comp(b, "real_losses")).toMatchObject({ status: "estimated", volume: "500.000" });
    expect(b.flags).not.toContain("negative_real_loss");
    const got = await env.admin.nrw.balance.get({ id: b.id });
    expect(got.componentsComputed).toBe(true);
    expect(got.components).toHaveLength(5);
    expect(await env.admin.nrw.balance.components({ id: b.id })).toMatchObject({ computed: true, apparentVolume: null, realVolume: "500.000", apparentUnavailable: ["unauthorised_consumption", "meter_inaccuracy", "data_handling", "unbilled_metered"] });
  });

  it("takes unauthorised use from cases, assumed percents from settings, and leaves real losses as the remainder", async () => {
    await assume(2, null);
    const x = await dmaWithNrw("Cases");
    const [a, b2] = x.accounts as [(typeof x.accounts)[0], (typeof x.accounts)[0]];
    await openCase(a, { assessedUnits: 30 });
    await openCase(b2, { assessedUnits: "10.5" }, "2025-02-20", "terminated_but_consuming");
    const falsePositive = await openCase(a, { assessedUnits: 900 });
    await env.admin.billing.cases.resolve({ caseId: falsePositive, decision: "false_positive", note: "Mistaken" });
    await openCase(a, { assessedUnits: 900 }, "2025-03-05"); // outside the window
    await openCase(a, { movedBy: 99 }, "2025-02-25"); // no assessed units: counted, but a volume it has not got
    // Context: leak jobs placed on the DMA (one in the window, one outside) and inspections with a finding.
    await job("leak", { areaId: x.dma });
    await job("leak", { areaId: x.dma, when: "2025-04-01" });
    await job("illegal_connection", { assetId: a.servicePointId, completed: true, finding: "bypass" });
    await job("illegal_connection", { assetId: b2.servicePointId, completed: true, finding: "none" });
    const run = (await compute(x.dma)).balances[0]!;
    // One case without units: the component states a count, not a volume.
    expect(comp(run, "unauthorised_consumption")).toMatchObject({ status: "unavailable", volume: null, detail: { cases: 3, casesWithoutVolume: 1, inspectionFindings: 1 } });
    expect(comp(run, "meter_inaccuracy")).toMatchObject({ status: "assumed", volume: "10.000" }); // 2% of 500
    expect(comp(run, "data_handling").volume).toBeNull();
    expect(comp(run, "real_losses")).toMatchObject({ status: "estimated", volume: "490.000", detail: { leakJobsPlacedOnDma: 1, apparentUnavailable: ["unauthorised_consumption", "data_handling", "unbilled_metered"] } });
  });

  it("counts no leak jobs as zero when nothing can raise them: without GIS the count is null", async () => {
    await assume(null, null);
    const x = await dmaWithNrw("NoGis");
    await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "billing", "metering", "nrw", "work-orders"]);
    try {
      expect(comp((await compute(x.dma)).balances[0]!, "real_losses").detail).toMatchObject({ leakJobsPlacedOnDma: null });
    } finally {
      await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "billing", "metering", "nrw", "work-orders", "gis"]);
    }
    expect(comp((await compute(x.dma)).balances[0]!, "real_losses").detail).toMatchObject({ leakJobsPlacedOnDma: 0 });
  });

  it("measures unauthorised use when every case carries assessed units", async () => {
    await assume(2, 1);
    const x = await dmaWithNrw("Assessed");
    const [a, b2] = x.accounts as [(typeof x.accounts)[0], (typeof x.accounts)[0]];
    await openCase(a, { assessedUnits: 30 });
    await openCase(b2, { assessedUnits: "10.5" }, "2025-02-20", "terminated_but_consuming");
    const run = (await compute(x.dma)).balances[0]!;
    expect(comp(run, "unauthorised_consumption")).toMatchObject({ status: "estimated", volume: "40.500" });
    expect(comp(run, "meter_inaccuracy").volume).toBe("10.000");
    expect(comp(run, "data_handling").volume).toBe("5.000"); // 1% of 500 authorised
    expect(comp(run, "real_losses").volume).toBe("444.500"); // 500 - 40.5 - 10 - 5
    const history = await env.admin.nrw.balance.history({ dmaId: x.dma });
    expect(history[0]).toMatchObject({ apparentVolume: "55.500", realVolume: "444.500", apparentUnavailable: ["unbilled_metered"] });
  });

  it("an explicit zero is a stated zero, not an unavailable component", async () => {
    await assume(0, null);
    const x = await dmaWithNrw("Zero");
    const run = (await compute(x.dma)).balances[0]!;
    expect(comp(run, "meter_inaccuracy")).toMatchObject({ status: "assumed", volume: "0.000" });
    expect(comp(run, "data_handling")).toMatchObject({ status: "unavailable", volume: null });
  });

  it("flags a negative real loss when the apparent components exceed NRW, raises its exception and resolves it", async () => {
    await assume(50, 100); // 250 + 500 against an NRW of 500
    const x = await dmaWithNrw("NegReal");
    const run = (await compute(x.dma)).balances[0]!;
    expect(comp(run, "real_losses")).toMatchObject({ volume: "-250.000", detail: { negative: true } });
    expect(run.flags).toContain("negative_real_loss");
    expect(run.status).toBe("ok"); // the balance itself is fine; the assumptions are the problem
    const raised = (await openExceptions("NRW_NEGATIVE_REAL_LOSS")).filter((e) => e.title.includes("NegReal"));
    expect(raised).toHaveLength(1);
    await assume(5, null);
    const fixed = (await compute(x.dma)).balances[0]!;
    expect(comp(fixed, "real_losses").volume).toBe("475.000");
    expect(fixed.flags).not.toContain("negative_real_loss");
    expect((await openExceptions("NRW_NEGATIVE_REAL_LOSS")).filter((e) => e.title.includes("NegReal"))).toHaveLength(0);
  });

  it("is one unit with its run: a replay adds nothing, a changed assumption adds another run with its own components", async () => {
    await assume(2, null);
    const x = await dmaWithNrw("Replay");
    const first = (await compute(x.dma)).balances[0]!;
    const again = (await compute(x.dma)).balances[0]!;
    expect(again).toMatchObject({ id: first.id, replayed: true });
    const count = async () => Number((await env.t.admin.execute<{ n: string }>(sql`select count(*)::text as n from nrw.loss_component c join nrw.balance_run r on r.id = c.balance_run_id where r.dma_id = ${x.dma}`))[0]!.n);
    expect(await count()).toBe(5);
    await assume(3, null);
    const next = (await compute(x.dma)).balances[0]!;
    expect(next.id).not.toBe(first.id);
    expect(await count()).toBe(10);
    // The earlier run keeps its components.
    expect(comp(await env.admin.nrw.balance.get({ id: first.id }), "meter_inaccuracy").volume).toBe("10.000");
    expect(comp(await env.admin.nrw.balance.get({ id: next.id }), "meter_inaccuracy").volume).toBe("15.000");
    // A new case changes the inputs too.
    await openCase(x.accounts[0]!, { assessedUnits: 5 });
    const third = (await compute(x.dma)).balances[0]!;
    expect(third.id).not.toBe(next.id);
    // A run from before the breakdown existed says so instead of failing.
    await env.t.admin.execute(sql`update nrw.balance_run set engine_version = 1 where id = ${first.id}`);
    expect(await env.admin.nrw.balance.get({ id: first.id })).toMatchObject({ componentsComputed: false, components: [] });
    expect(await env.admin.nrw.balance.components({ id: first.id })).toMatchObject({ computed: false, components: [] });
  });

  it("keeps the components away from other tenants and out of a limited member's other DMAs", async () => {
    await assume(2, null);
    const x = await dmaWithNrw("Secret");
    const run = (await compute(x.dma)).balances[0]!;
    await expectCode(env.outsider().nrw.balance.components({ id: run.id }), "NOT_FOUND");
    const other = await env.newDma("Mine");
    await env.admin.access.setScope({ userId: env.members.limited.userId, areaIds: [other], routeIds: [] });
    await expectCode(env.limited().nrw.balance.components({ id: run.id }), "NOT_FOUND");
    expect((await env.accountant().nrw.balance.components({ id: run.id })).components).toHaveLength(5);
    // Components are insert-only.
    await expect(env.t.app.execute(sql`update nrw.loss_component set volume = 0 where balance_run_id = ${run.id}`)).rejects.toThrow();
  });
});
