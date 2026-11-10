import { createDatabase } from "@flowless/db";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runJobs } from "../../../kernel/jobs";
import { jobs } from "../../../wiring";
import { seedBenchAccounts } from "./bench-seed";
import { setupBillingEnv, type BillingEnv } from "./test-support";

/*
 * NF-11 benchmark of the billing run (P4-4 / P5-4 / P5-8). Skipped unless BILLING_BENCH=1.
 *   BILLING_BENCH_N        accounts (default 2000)
 *   BILLING_BENCH_WORKERS  parallel runners, each with its own connection pool (default 4)
 *   BILLING_BENCH_PROCS    >0: run that many separate worker processes (tsx) instead of in-process runners
 *   BILLING_BENCH_CONCURRENCY jobs run at once inside each runner (default 1)
 *   BILLING_BENCH_BATCH    jobs claimed per runJobs call (default 50)
 * The accounts are seeded by `bench-seed.ts` (direct SQL, test only). The interactive reads
 * (cycles.progress, statement, readings list) are timed afterwards against the full dataset.
 */
const enabled = process.env.BILLING_BENCH === "1";
const N = Number(process.env.BILLING_BENCH_N ?? 2000);
const WORKERS = Number(process.env.BILLING_BENCH_WORKERS ?? 4);
const PROCS = Number(process.env.BILLING_BENCH_PROCS ?? 0);
const CONCURRENCY = Number(process.env.BILLING_BENCH_CONCURRENCY ?? 1);
const BATCH = Number(process.env.BILLING_BENCH_BATCH ?? 50);
const log = (s: string) => process.stderr.write(`bench: ${s}\n`);
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(xs.length * 0.95) - 1)] ?? 0;

describe.skipIf(!enabled)("billing run throughput", () => {
  let env: BillingEnv;
  beforeAll(async () => {
    env = await setupBillingEnv({ metering: true });
    const current = (await env.admin.config.list()).find((s) => s.key === "billing.policy");
    await env.admin.config.set({ key: "billing.policy", value: { ...(current?.value as object), usageInvoiceTypeCode: "water_bill" }, expectedVersion: current?.version ?? 0 });
  }, 600_000);
  afterAll(() => env?.t.stop());

  it(`bills ${N} accounts`, async () => {
    const scheme = (await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "S" })).id;
    const route = (await env.admin.hierarchy.createRoute({ code: "RB", name: "Bench" })).id;
    let t0 = Date.now();
    await seedBenchAccounts(env.t.admin, { organizationId: env.orgA, userId: env.members.admin.userId, categoryId: env.categoryId, schemeId: scheme, routeId: route, accounts: N });
    log(`seeded ${N} accounts (12 readings each) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    t0 = Date.now();
    const cycleId = (await env.admin.billing.cycles.open({ routeId: route, period: "2025-02" })).cycle.id;
    log(`cycle open (snapshot of ${N} accounts) ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    for (const to of ["reading_window", "validation", "estimation"] as const) await env.admin.billing.cycles.advance({ cycleId, to });
    t0 = Date.now();
    const advanced = await env.admin.billing.cycles.advance({ cycleId, to: "calculation" });
    log(`enqueue ${N} jobs ${Date.now() - t0} ms`);
    expect(advanced.enqueued).toBe(N);

    let statements = 0;
    const shapes = new Map<string, number>();
    const runStart = { at: 0 };
    let claimedTotal = 0;
    let seconds = 0;
    if (PROCS > 0) {
      // Real horizontal scaling: one Node process (own pool, own event loop) per runner.
      const tsx = fileURLToPath(new URL("../../../../../../apps/worker/node_modules/.bin/tsx", import.meta.url));
      const script = fileURLToPath(new URL("./bench-runner.ts", import.meta.url));
      const kids = Array.from({ length: PROCS }, () => {
        const child = spawn(tsx, [script], { env: { ...process.env, ...(process.env.BILLING_BENCH_CHILD_NODE_OPTIONS ? { NODE_OPTIONS: process.env.BILLING_BENCH_CHILD_NODE_OPTIONS } : {}), BENCH_DATABASE_URL: env.t.urlFor("flowless_api"), BENCH_BATCH: String(BATCH), BENCH_CONCURRENCY: String(CONCURRENCY) }, stdio: ["pipe", "pipe", "inherit"] });
        const lines = createInterface({ input: child.stdout });
        const next = () => new Promise<string>((resolve) => lines.once("line", resolve));
        return { child, ready: next(), result: undefined as Promise<string> | undefined, next };
      });
      await Promise.all(kids.map((k) => k.ready));
      for (const k of kids) k.result = k.next();
      runStart.at = Date.now();
      for (const k of kids) k.child.stdin.write("go\n");
      const results = await Promise.all(kids.map((k) => k.result!));
      seconds = (Date.now() - runStart.at) / 1000;
      for (const r of results) claimedTotal += (JSON.parse(r) as { claimed: number }).claimed;
    } else {
      const pools = Array.from({ length: WORKERS }, () => createDatabase(env.t.urlFor("flowless_api"), { max: CONCURRENCY + 1, debug: (_c, q) => { statements++; const k = q.replace(/\s+/g, " ").slice(0, 110); shapes.set(k, (shapes.get(k) ?? 0) + 1); } }));
      runStart.at = Date.now();
      await Promise.all(
        pools.map(async (p) => {
          for (;;) {
            const r = await runJobs(p.db, jobs, { batch: BATCH, concurrency: CONCURRENCY });
            claimedTotal += r.claimed;
            if (r.claimed === 0) return;
          }
        }),
      );
      seconds = (Date.now() - runStart.at) / 1000;
      await Promise.all(pools.map((p) => p.close()));
      if (process.env.BILLING_BENCH_SHAPES === "1") for (const [k, n] of [...shapes].sort((a, b) => b[1] - a[1]).slice(0, 60)) log(`  ${(n / N).toFixed(2)} x ${k}`);
    }
    const progress = await env.admin.billing.cycles.progress({ cycleId });
    log(`RESULT ${N} accounts, ${PROCS > 0 ? `${PROCS} process(es)` : `${WORKERS} in-process runner(s)`}, batch ${BATCH}, concurrency ${CONCURRENCY}: ${seconds.toFixed(1)}s = ${(N / seconds).toFixed(1)} accounts/s = ${Math.round((N / seconds) * 3600).toLocaleString()} accounts/hour; outcomes ${JSON.stringify(progress.byOutcome)}; ${(statements / N).toFixed(1)} statements/job`);
    expect(claimedTotal).toBeGreaterThanOrEqual(N);
    expect(progress.byOutcome.none).toBe(0);

    // Interactive reads against the full dataset (NF-11: < 2 s p95).
    const [sample] = await env.rows<{ account_id: string }>(sql`select account_id from billing.cycle_outcome where cycle_id = ${cycleId} limit 1`);
    const accountId = sample!.account_id;
    const [meter] = await env.rows<{ id: string }>(sql`select m.id from metering.meter m join metering.installation i on i.meter_id = m.id join accounts.service_point sp on sp.id = i.service_point_id where sp.account_id = ${accountId}`);
    const timings: Record<string, number[]> = { progress: [], statement: [], accounts_page: [], completeness: [], readings_list: [], readings_by_meter: [] };
    for (let i = 0; i < 20; i++) {
      const time = async (k: string, fn: () => Promise<unknown>) => {
        const s = Date.now();
        await fn();
        timings[k]!.push(Date.now() - s);
      };
      await time("progress", () => env.admin.billing.cycles.progress({ cycleId }));
      await time("statement", () => env.admin.billing.statement({ accountId }));
      await time("accounts_page", () => env.admin.billing.cycles.accounts({ cycleId, limit: 50 } as never));
      await time("completeness", () => env.admin.billing.cycles.completeness({ cycleId }));
      await time("readings_list", () => env.admin.metering.readings.list({ limit: 50 } as never));
      await time("readings_by_meter", () => env.admin.metering.readings.list({ meterId: meter!.id } as never));
    }
    for (const [k, xs] of Object.entries(timings)) log(`read ${k}: p95 ${p95(xs)} ms (median ${[...xs].sort((a, b) => a - b)[10]} ms)`);
  }, 7_200_000);
});
