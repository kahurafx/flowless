import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transaction } from "./client";
import { balanceRun } from "./schema";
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

  it("holds one run per DMA, window and inputs, and another once the inputs differ", async () => {
    const dma = await newDma(tenants.a.id);
    await asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma, { inputsHash: "h1" })));
    await expect(asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma, { inputsHash: "h1" })))).rejects.toMatchObject(pgError(/balance_run_inputs_unique|duplicate key/));
    await asA((tx) => tx.insert(balanceRun).values(run(tenants.a.id, dma, { inputsHash: "h2" })));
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

  it("finds organizations licensed for NRW through the worker's finder", async () => {
    await t.admin.execute(sql`delete from kernel.organization_module where organization_id = ${tenants.a.id} and module = 'nrw'`);
    await t.admin.execute(sql`insert into kernel.organization_module (organization_id, module) values (${tenants.a.id}, 'nrw')`);
    const orgs = await t.app.execute<{ organization_id: string }>(sql`select * from nrw.balance_organizations(null::uuid, 100)`);
    expect(orgs.map((o) => o.organization_id)).toContain(tenants.a.id);
    expect(orgs.map((o) => o.organization_id)).not.toContain(tenants.b.id);
  });
});
