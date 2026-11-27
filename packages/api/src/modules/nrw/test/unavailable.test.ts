import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FEB, setupNrwEnv, type NrwEnv } from "./test-support";

/*
 * R-01, UAT U-953: a figure whose input is missing is unavailable (null, an empty cell), never 0, in the stored run and in every read,
 * including runs an earlier engine stored with 0; a measured zero stays 0.
 */

let env: NrwEnv;
beforeAll(async () => {
  env = await setupNrwEnv();
});
afterAll(() => env?.t.stop());

const compute = async (dmaId: string) => (await env.admin.nrw.balance.compute({ dmaId, ...FEB })).balances[0]!;

/** Every read of one DMA's balance: compute's result is checked by the caller. */
async function readsOf(dmaId: string) {
  const [listed] = await env.admin.nrw.balance.list({ dmaId });
  const got = await env.admin.nrw.balance.get({ id: listed!.id });
  const [history] = await env.admin.nrw.balance.history({ dmaId });
  const report = (await env.admin.reports.run({ key: "nrw.balance_by_dma", params: { dmaId } })).rows[0]!;
  const csv = (await env.admin.reports.export({ key: "nrw.balance_by_dma", params: { dmaId }, format: "csv" })).content;
  // One row only; a quoted field may hold a comma ("Billed, metered actual (m3)").
  const [headings, cells] = csv.trim().split(/\r?\n/).map((line) => [...line.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g)].map((m) => m[1]!.replaceAll('"', "")));
  const cell = (heading: string) => cells![headings!.findIndex((h) => h.includes(heading))];
  return { listed: listed!, got, history: history!, report, cell };
}

const NO_INPUT = { systemInputInlet: null, systemInputOutlet: null, netInput: null };

describe("R-01: a missing input is unavailable, never zero", () => {
  it("stores and reads null system input when the bulk meter has no reading for the window", async () => {
    const dma = await env.newDma("Unread");
    await env.bulkMeter(dma, "inlet", 100, 2); // read only before the window
    const a = await env.newAccount(dma);
    await env.meterAccount(a);
    await env.billActual(a, 10);
    const b = await compute(dma);
    expect(b).toMatchObject({ ...NO_INPUT, status: "incomplete", billedMeteredActual: "10.000" });
    const [stored] = await env.t.admin.execute(sql`select system_input_inlet, system_input_outlet, net_input from nrw.balance_run where id = ${b.id}`);
    expect(stored).toEqual({ system_input_inlet: null, system_input_outlet: null, net_input: null });

    const r = await readsOf(dma);
    for (const row of [r.listed, r.got, r.history]) expect(row).toMatchObject(NO_INPUT);
    expect((r.got.inputs as { bulkMeters: unknown[] }).bulkMeters).toMatchObject([{ coveredDays: 0, volume: null }]);
    expect(r.report).toMatchObject({ netInput: null, billedActual: "10.000" });
    expect(r.cell("Net system input")).toBe("");
    const events = await env.t.admin.execute<{ payload: unknown }>(sql`select payload from kernel.outbox_event where type = 'nrw.balance_computed' and payload->>'runId' = ${b.id}`);
    expect(events[0]!.payload).toMatchObject({ netInput: null, billedAuthorisedTotal: "10.000" });
  });

  it("keeps a measured zero as zero: a fully read inlet through which nothing passed", async () => {
    const dma = await env.newDma("Dry");
    const inlet = await env.bulkMeter(dma, "inlet", 1_000);
    await env.readBulk(inlet.meter.id, 1_000, "2025-02-28");
    const a = await env.newAccount(dma);
    await env.meterAccount(a);
    await env.billActual(a, 10);
    const zero = { systemInputInlet: "0.000", systemInputOutlet: "0.000", netInput: "0.000" };
    const b = await compute(dma);
    expect(b).toMatchObject({ ...zero, status: "incomplete" });
    expect(b.flags).toContain("zero_net_input");
    const r = await readsOf(dma);
    for (const row of [r.listed, r.got, r.history]) expect(row).toMatchObject(zero);
    expect((r.got.inputs as { bulkMeters: unknown[] }).bulkMeters).toMatchObject([{ volume: 0 }]);
    expect(r.report).toMatchObject({ netInput: "0.000" });
    expect(r.cell("Net system input")).toBe("0.000");
  });

  it("reads a run an earlier engine stored with zeros as unavailable, without changing it", async () => {
    const dma = await env.newDma("Old");
    const id = randomUUID();
    const inputs = JSON.stringify({ bulkMeters: [{ serial: "B-OLD", direction: "inlet", volume: 0, coveredDays: 0 }] });
    await env.t.admin.execute(sql`insert into nrw.balance_run (id, organization_id, dma_id, window_from, window_to, trigger, inputs_hash, engine_version, system_input_inlet, system_input_outlet, net_input, billed_metered_actual, billed_estimated, billed_assumed, billed_authorised_total, coverage_share, actual_share, accounts_total, accounts_with_actual_span, accounts_assumed, status, flags, inputs)
      values (${id}, ${env.orgA}, ${dma}, ${FEB.from}, ${FEB.to}, 'schedule', 'old', 3, 0, 0, 0, 0, 0, 0, 0, null, null, 0, 0, 0, 'incomplete', '["no_accounts","no_bulk_meter"]'::jsonb, ${inputs}::jsonb)`);
    await env.t.admin.execute(sql`insert into nrw.loss_component (organization_id, balance_run_id, code, category, volume, status, source, detail) values (${env.orgA}, ${id}, 'meter_inaccuracy', 'apparent', 0, 'assumed', 'Assumed', '{}'::jsonb), (${env.orgA}, ${id}, 'data_handling', 'apparent', 0, 'assumed', 'Assumed', '{}'::jsonb)`);
    const gone = { ...NO_INPUT, billedMeteredActual: null, billedEstimated: null, billedAssumed: null, billedAuthorisedTotal: null };

    const r = await readsOf(dma);
    for (const row of [r.listed, r.got, r.history]) expect(row).toMatchObject(gone);
    for (const c of r.got.components) expect(c).toMatchObject({ volume: null, status: "unavailable" });
    expect(r.history.apparentVolume).toBeNull();
    expect((await env.admin.nrw.balance.components({ id })).apparentVolume).toBeNull();
    expect((r.got.inputs as { bulkMeters: unknown[] }).bulkMeters).toMatchObject([{ volume: null }]);
    expect(r.report).toMatchObject({ netInput: null, billedActual: null, billedEstimated: null, billedAssumed: null, authorised: null, meterInaccuracy: null, dataHandling: null });
    for (const heading of ["Net system input", "Billed, metered actual", "Authorised consumption", "Meter inaccuracy"]) expect(r.cell(heading)).toBe("");
    const [stored] = await env.t.admin.execute<{ net_input: string }>(sql`select net_input from nrw.balance_run where id = ${id}`);
    expect(stored!.net_input).toBe("0.000");
  });

  it("masks only the system input of an older run whose inlet was not read, keeping what was billed", async () => {
    const dma = await env.newDma("Old unread");
    const id = randomUUID();
    await env.t.admin.execute(sql`insert into nrw.balance_run (id, organization_id, dma_id, window_from, window_to, trigger, inputs_hash, engine_version, system_input_inlet, system_input_outlet, net_input, billed_metered_actual, billed_estimated, billed_assumed, billed_authorised_total, coverage_share, actual_share, accounts_total, accounts_with_actual_span, accounts_assumed, status, flags, inputs)
      values (${id}, ${env.orgA}, ${dma}, ${FEB.from}, ${FEB.to}, 'schedule', 'old', 3, 0, 0, 0, 10, 0, 0, 10, 1, 1, 1, 1, 0, 'incomplete', '["bulk_incomplete","bulk_stale"]'::jsonb, '{}'::jsonb)`);
    const billed = { billedMeteredActual: "10.000", billedEstimated: "0.000", billedAssumed: "0.000", billedAuthorisedTotal: "10.000", coverageShare: "1.0000" };
    const r = await readsOf(dma);
    for (const row of [r.listed, r.got, r.history]) expect(row).toMatchObject({ ...NO_INPUT, ...billed });
    expect(r.report).toMatchObject({ netInput: null, billedActual: "10.000", billedEstimated: "0.000", authorised: "10.000" });
    expect(r.cell("Net system input")).toBe("");
    expect(r.cell("Billed, metered actual")).toBe("10.000");
  });

  it("without Billing, the billed figures and both shares are unavailable", async () => {
    const caller = env.noBilling();
    const scheme = await caller.hierarchy.createArea({ level: "scheme", code: "SD", name: "Scheme D" });
    const area = await caller.hierarchy.createArea({ level: "dma", code: "DD", name: "No billing", parentId: scheme.id });
    const customer = await caller.accounts.customers.create({ type: "person", name: "Someone" });
    const account = await caller.accounts.create({ customerId: customer.id });
    await caller.accounts.servicePoints.create({ accountId: account.id, address: "Plot", dmaId: area.id });
    await caller.accounts.activate({ accountId: account.id, reason: "Test", override: true });
    await caller.nrw.balance.compute({ dmaId: area.id, ...FEB });
    const row = (await caller.reports.run({ key: "nrw.balance_by_dma", params: {} })).rows[0]!;
    expect(row).toMatchObject({ billedActual: null, billedEstimated: null, authorised: null, coverage: null, actualShare: null });
    expect((await caller.nrw.balance.list({}))[0]).toMatchObject({ billedMeteredActual: null, billedEstimated: null, billedAuthorisedTotal: null, coverageShare: null, actualShare: null });
  });
});
