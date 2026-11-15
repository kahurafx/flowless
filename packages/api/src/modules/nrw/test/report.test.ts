import { withTenant } from "@flowless/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reportPublishProblems } from "../../../kernel/report-guard";
import { expectCode, FEB, setupNrwEnv, type NrwEnv } from "./test-support";
import { balanceByDma } from "../reports";

let env: NrwEnv;
beforeAll(async () => {
  env = await setupNrwEnv();
});
afterAll(() => env?.t.stop());

/** 1,000 units in, three metered customers billed 500: NRW 500 (50%). */
async function dmaWithNrw(name: string) {
  const dma = await env.newDma(name);
  const inlet = await env.bulkMeter(dma, "inlet", 5_000);
  await env.readBulk(inlet.meter.id, 6_000, "2025-02-28");
  for (const units of [200, 200, 100]) {
    const a = await env.newAccount(dma);
    await env.meterAccount(a);
    await env.billActual(a, units);
  }
  return dma;
}

describe("nrw.balance_by_dma (R-01, X-01, X-03)", () => {
  it("passes the X-04 guard, runs per DMA with exact decimals, and exports a negative-safe file", async () => {
    const one = await dmaWithNrw("Report A");
    const two = await dmaWithNrw("Report B");
    await env.admin.nrw.balance.compute(FEB);

    const run = await env.admin.reports.run({ key: "nrw.balance_by_dma", params: {} });
    const rows = run.rows.filter((r) => r["dmaId"] === one || r["dmaId"] === two);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ dma: "Report A", status: "ok", nrwVolume: "500.000", netInput: "1000.000", realLosses: "500.000", unauthorised: null, windowFrom: "2025-02-01", windowTo: "2025-02-28" });
    expect(String(rows[0]!["nrwPercent"])).toBe("50.0000");

    const byStatus = await env.admin.reports.run({ key: "nrw.balance_by_dma", params: { status: "negative" } });
    expect(byStatus.rows.some((r) => r["dmaId"] === one)).toBe(false);
    const exact = await env.admin.reports.run({ key: "nrw.balance_by_dma", params: { windowFrom: "2025-02-01", windowTo: "2025-02-28", dmaId: one } });
    expect(exact.rows.map((r) => r["dmaId"])).toEqual([one]);
    const none = await env.admin.reports.run({ key: "nrw.balance_by_dma", params: { windowFrom: "2024-01-01", dmaId: one } });
    expect(none.rows).toEqual([]);

    const csv = await env.admin.reports.export({ key: "nrw.balance_by_dma", params: { dmaId: one }, format: "csv" });
    expect(csv.content).toContain("Report A");
    expect(csv.content).toContain("500.000");
    const xlsx = await env.admin.reports.export({ key: "nrw.balance_by_dma", params: {}, format: "xlsx" });
    expect(xlsx.encoding).toBe("base64");
  });

  it("is confined to the DMAs of a limited member's area scope, and is not offered without nrw:read or the module", async () => {
    const one = await dmaWithNrw("Scoped A");
    const two = await dmaWithNrw("Scoped B");
    await env.admin.nrw.balance.compute(FEB);
    await env.admin.access.setScope({ userId: env.members.limited.userId, areaIds: [one], routeIds: [] });
    await env.admin.access.setScope({ userId: env.members.routeOnly.userId, areaIds: [], routeIds: [env.route.id] });
    const limited = await env.limited().reports.run({ key: "nrw.balance_by_dma", params: { visibleDmaIds: null } });
    expect(limited.rows.map((r) => r["dmaId"])).toEqual([one]);
    expect(limited.rows.some((r) => r["dmaId"] === two)).toBe(false);
    expect((await env.routeOnly().reports.run({ key: "nrw.balance_by_dma", params: {} })).rows).toEqual([]);
    await expectCode(env.clerk().reports.run({ key: "nrw.balance_by_dma", params: {} }), "FORBIDDEN");
    await expectCode(env.bare().reports.run({ key: "nrw.balance_by_dma", params: {} }), "NOT_FOUND");
    expect((await env.outsider().reports.run({ key: "nrw.balance_by_dma", params: {} })).rows).toEqual([]);
  });

  it("reads only tables with a tenant column and row-level security", async () => {
    const problems = await withTenant(env.t.app, env.orgA, (tx) => reportPublishProblems(tx, balanceByDma.query(balanceByDma.params.parse({}))));
    expect(problems).toEqual([]);
  });
});
