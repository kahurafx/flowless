import { sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transaction } from "./client";
import { balanceRun, lossComponent } from "./schema";
import { withTenant } from "./tenant";
import { startTestDatabase, tenants, type TestDatabase } from "./testing";

/** Drizzle wraps driver errors; the Postgres error is the `cause`. */
const pgError = (pattern: RegExp) => ({ cause: { message: expect.stringMatching(pattern) } });

let t: TestDatabase;
beforeAll(async () => {
  t = await startTestDatabase();
});
afterAll(() => t?.stop());

const asA = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app, tenants.a.id, fn);
const asB = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app, tenants.b.id, fn);

async function newDma(org: string) {
  const id = randomUUID();
  await t.admin.execute(sql`insert into kernel.area (id, organization_id, level, code, name) values (${id}, ${org}, 'dma', ${`D-${id.slice(0, 6)}`}, 'DMA')`);
  return id;
}

const run = (org: string, dmaId: string, over: Partial<typeof balanceRun.$inferInsert> = {}): typeof balanceRun.$inferInsert => ({
  organizationId: org,
  dmaId,
  windowFrom: "2026-10-01",
  windowTo: "2026-10-31",
  trigger: "manual",
  inputsHash: randomUUID(),
  engineVersion: 1,
  systemInputInlet: "1000.000",
  systemInputOutlet: "0.000",
  netInput: "1000.000",
  billedMeteredActual: "700.000",
  billedEstimated: "0.000",
  billedAssumed: "0.000",
  billedAuthorisedTotal: "700.000",
  nrwVolume: "300.000",
  nrwPercent: "30.0000",
  coverageShare: "1.0000",
  accountsTotal: 10,
  accountsWithActualSpan: 10,
  accountsAssumed: 0,
  status: "ok",
  flags: [],
  inputs: {},
  ...over,
});

describe("nrw.balance_run (R-01)", () => {
  it("isolates the table by organization", async () => {
    const dma = await newDma(tenants.a.id);
    const [row] = await asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma)).returning());
    expect(await asB((tx) => tx.select().from(balanceRun))).toEqual([]);
    expect((await asA((tx) => tx.select().from(balanceRun))).map((r) => r.id)).toContain(row!.id);
    await expect(asB((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma)))).rejects.toThrow();
  });

  it("is append-only for the app role", async () => {
    const dma = await newDma(tenants.a.id);
    const [row] = await asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma)).returning());
    await expect(asA((tx) => tx.update(balanceRun).set({ status: "negative" }).where(sql`id = ${row!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.delete(balanceRun).where(sql`id = ${row!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
  });

  it("holds several runs for one DMA and window, even with the same inputs hash (the computation dedupes against the newest run, so a change and its undoing both stay in the history)", async () => {
    const dma = await newDma(tenants.a.id);
    for (const h of ["h1", "h2", "h1"]) await asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma, { inputsHash: h })));
    expect(await asA((tx) => tx.select().from(balanceRun).where(sql`dma_id = ${dma}`))).toHaveLength(3);
  });

  it("keeps an actual share between 0 and 1", async () => {
    const dma = await newDma(tenants.a.id);
    await asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma, { actualShare: "0.5000" })));
    await expect(asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma, { inputsHash: "x", actualShare: "1.5000" })))).rejects.toMatchObject(pgError(/balance_run_actual_share_valid|check/));
  });

  it("refuses a DMA that is not the organization's, a bad window, a percent without a volume and a share above one", async () => {
    const other = await newDma(tenants.b.id);
    await expect(asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, other)))).rejects.toMatchObject(pgError(/balance_run_dma_fk|foreign key/));
    const dma = await newDma(tenants.a.id);
    await expect(asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma, { windowTo: "2026-09-30" })))).rejects.toMatchObject(pgError(/balance_run_window_valid/));
    await expect(asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma, { nrwVolume: null })))).rejects.toMatchObject(pgError(/balance_run_percent_needs_volume/));
    await expect(asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma, { coverageShare: "1.5000" })))).rejects.toMatchObject(pgError(/balance_run_coverage_valid|numeric field overflow/));
    await expect(asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma, { status: "maybe" as "ok" })))).rejects.toMatchObject(pgError(/balance_run_status_valid/));
  });

  it("stores a negative volume as it came out", async () => {
    const dma = await newDma(tenants.a.id);
    const [row] = await asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma, { nrwVolume: "-50.000", nrwPercent: "-5.0000", status: "negative" })).returning());
    expect(row).toMatchObject({ nrwVolume: "-50.000", nrwPercent: "-5.0000", status: "negative" });
  });

  describe("nrw.loss_component (R-02)", () => {
    const comp = (org: string, runId: string, over: Partial<typeof lossComponent.$inferInsert> = {}): typeof lossComponent.$inferInsert => ({
      organizationId: org,
      balanceRunId: runId,
      code: "meter_inaccuracy",
      category: "apparent",
      volume: "10.000",
      status: "assumed",
      source: "test",
      detail: {},
      ...over,
    });
    async function runOf(org: string, tenant: typeof asA) {
      const dma = await newDma(org);
      const [r] = await tenant((tx) => tx.insert(balanceRun).values(run(org, dma)).returning());
      return r!.id;
    }

    it("isolates by organization and is append-only", async () => {
      const id = await runOf(tenants.a.id, asA);
      const [row] = await asA((tx) => tx.insert(lossComponent).values(comp(tenants.a.id, id)).returning());
      expect(await asB((tx) => tx.select().from(lossComponent))).toEqual([]);
      await expect(asB((tx) => tx.insert(lossComponent).values(comp(tenants.a.id, id, { code: "data_handling" })))).rejects.toThrow();
      await expect(asA((tx) => tx.update(lossComponent).set({ volume: "1.000" }).where(sql`id = ${row!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
      await expect(asA((tx) => tx.delete(lossComponent).where(sql`id = ${row!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    });

    it("holds one component per run and code, and only for a run of the same organization", async () => {
      const id = await runOf(tenants.a.id, asA);
      await asA((tx) => tx.insert(lossComponent).values(comp(tenants.a.id, id)));
      await expect(asA((tx) => tx.insert(lossComponent).values(comp(tenants.a.id, id)))).rejects.toMatchObject(pgError(/loss_component_run_code_unique|duplicate key/));
      const other = await runOf(tenants.b.id, asB);
      await expect(asA((tx) => tx.insert(lossComponent).values(comp(tenants.a.id, other)))).rejects.toMatchObject(pgError(/loss_component_run_fk|foreign key/));
    });

    it("keeps no data distinct from zero and refuses a negative apparent volume", async () => {
      const id = await runOf(tenants.a.id, asA);
      await expect(asA((tx) => tx.insert(lossComponent).values(comp(tenants.a.id, id, { volume: null })))).rejects.toMatchObject(pgError(/loss_component_volume_matches_status/));
      await expect(asA((tx) => tx.insert(lossComponent).values(comp(tenants.a.id, id, { status: "unavailable" })))).rejects.toMatchObject(pgError(/loss_component_volume_matches_status/));
      await expect(asA((tx) => tx.insert(lossComponent).values(comp(tenants.a.id, id, { volume: "-1.000" })))).rejects.toMatchObject(pgError(/loss_component_volume_sign/));
      await asA((tx) => tx.insert(lossComponent).values(comp(tenants.a.id, id, { code: "data_handling", volume: null, status: "unavailable" })));
      await asA((tx) => tx.insert(lossComponent).values(comp(tenants.a.id, id, { code: "real_losses", category: "real", volume: "-5.000", status: "estimated" })));
    });
  });

  it("migration 0101 turns a stored under-registration of 0 (the old 'not assumed') into not set, and leaves real values", async () => {
    const statements = readFileSync(new URL("../migrations/0101_nrw_loss_component_access.sql", import.meta.url), "utf8").split("--> statement-breakpoint");
    const data = statements.find((x) => x.includes('INSERT INTO "kernel"."config_version"'))!;
    const put = (org: string, version: number, value: object) =>
      t.admin.execute(sql`insert into kernel.config_version (organization_id, key, version, value, effective_from) values (${org}, 'nrw.lossAssumptions', ${version}, ${JSON.stringify(value)}::jsonb, now() - interval '1 day')`);
    await put(tenants.a.id, 1, { meterUnderRegistrationPercent: 0, dataHandlingErrorPercent: 2 });
    await put(tenants.b.id, 1, { meterUnderRegistrationPercent: 3, dataHandlingErrorPercent: null });
    await t.admin.execute(sql.raw(data));
    const latest = async (org: string) => (await t.admin.execute<{ version: number; value: Record<string, unknown> }>(sql`select version, value from kernel.config_version where organization_id = ${org} and key = 'nrw.lossAssumptions' order by version desc limit 1`))[0]!;
    expect(await latest(tenants.a.id)).toMatchObject({ version: 2, value: { meterUnderRegistrationPercent: null, dataHandlingErrorPercent: 2 } });
    expect(await latest(tenants.b.id)).toMatchObject({ version: 1, value: { meterUnderRegistrationPercent: 3 } });
  });

  it("finds organizations licensed for NRW through the worker's finder", async () => {
    await t.admin.execute(sql`delete from kernel.organization_module where organization_id = ${tenants.a.id} and module = 'nrw'`);
    await t.admin.execute(sql`insert into kernel.organization_module (organization_id, module) values (${tenants.a.id}, 'nrw')`);
    const orgs = await t.app.execute<{ organization_id: string }>(sql`select * from nrw.balance_organizations(null::uuid, 100)`);
    expect(orgs.map((o) => o.organization_id)).toContain(tenants.a.id);
    expect(orgs.map((o) => o.organization_id)).not.toContain(tenants.b.id);
  });

  it("finds organizations licensed for Metering with bulk schedules through the worker's finder (M-12)", async () => {
    for (const org of [tenants.a.id, tenants.b.id]) {
      await t.admin.execute(sql`insert into kernel.organization_module (organization_id, module) values (${org}, 'metering') on conflict do nothing`);
    }
    await t.admin.execute(sql`insert into kernel.config_version (organization_id, key, version, value, effective_from) values (${tenants.a.id}, 'metering.bulk_schedules', 1, '{"schedules": []}'::jsonb, now())`);
    const orgs = await t.app.execute<{ organization_id: string }>(sql`select * from metering.bulk_task_organizations(null::uuid, 100)`);
    expect(orgs.map((o) => o.organization_id)).toEqual([tenants.a.id]);
  });
});
