import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, it } from "vitest";
import { seedBenchAccounts } from "./bench-seed";
import { setupBillingEnv, type BillingEnv } from "./test-support";

/*
 * Plans and timings of the interactive reads on a big cycle (P5-8). Skipped unless
 * BILLING_BENCH_READS=1 (BILLING_BENCH_N accounts, default 100000). It seeds by SQL, opens the
 * cycle through the API and writes one outcome per account by SQL (the read shape, not the
 * billing), then prints EXPLAIN (ANALYZE) of the candidates.
 */
const enabled = process.env.BILLING_BENCH_READS === "1";
const N = Number(process.env.BILLING_BENCH_N ?? 100_000);
const log = (s: string) => process.stderr.write(`reads: ${s}\n`);

describe.skipIf(!enabled)("interactive reads on a big cycle", () => {
  let env: BillingEnv;
  beforeAll(async () => {
    env = await setupBillingEnv({ metering: true });
  }, 600_000);
  afterAll(() => env?.t.stop());

  it("explains", async () => {
    const scheme = (await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "S" })).id;
    const route = (await env.admin.hierarchy.createRoute({ code: "RB", name: "Bench" })).id;
    await seedBenchAccounts(env.t.admin, { organizationId: env.orgA, userId: env.members.admin.userId, categoryId: env.categoryId, schemeId: scheme, routeId: route, accounts: N });
    const cycleId = (await env.admin.billing.cycles.open({ routeId: route, period: "2025-02" })).cycle.id;
    await env.t.admin.execute(sql`set session_replication_role = replica`);
    await env.t.admin.execute(sql`insert into billing.cycle_outcome (organization_id, cycle_id, account_id, outcome, reason) select organization_id, cycle_id, account_id, 'excluded', 'bench' from billing.cycle_account where cycle_id = ${cycleId}`);
    await env.t.admin.execute(sql`analyze billing.cycle_outcome`);
    const run = async (name: string, q: ReturnType<typeof sql>) => {
      const rows = await env.t.admin.execute<{ "QUERY PLAN": string }>(sql`explain (analyze, buffers, costs off) ${q}`);
      const plan = rows.map((r) => r["QUERY PLAN"]);
      log(`--- ${name}\n${plan.filter((l) => /Execution Time|Planning Time|Scan|Join|Aggregate|Sort/.test(l)).join("\n")}`);
    };
    await run("progress (current)", sql`
      select count(*) as expected, count(*) filter (where o.outcome = 'excluded') as excluded, count(*) filter (where o.outcome is null) as none
        from billing.cycle_account a
        left join lateral (select x.outcome, x.flagged from billing.cycle_outcome x where x.organization_id = a.organization_id and x.cycle_id = a.cycle_id and x.account_id = a.account_id order by x.seq desc limit 1) o on true
       where a.cycle_id = ${cycleId} and a.expected`);
    await run("progress (distinct on)", sql`
      select count(*) as expected, count(*) filter (where o.outcome = 'excluded') as excluded, count(*) filter (where o.outcome is null) as none
        from billing.cycle_account a
        left join (select distinct on (x.account_id) x.account_id, x.outcome, x.flagged from billing.cycle_outcome x where x.cycle_id = ${cycleId} order by x.account_id, x.seq desc) o on o.account_id = a.account_id
       where a.cycle_id = ${cycleId} and a.expected`);
    await env.t.admin.execute(sql`insert into kernel.job (organization_id, type, payload, status, max_attempts, idempotency_key, run_at, finished_at)
      select organization_id, 'billing.bill_account', '{}'::jsonb, 'done', 3, 'bill:' || cycle_id || ':' || account_id || ':0', now(), now() from billing.cycle_account where cycle_id = ${cycleId}`);
    await env.t.admin.execute(sql`analyze kernel.job`);
    await run("progress: job counts", sql`select status, count(*)::text as n from kernel.job where type = 'billing.bill_account' and idempotency_key like ${`bill:${cycleId}:%`} group by status`);
    await run("progress: failures", sql`
      select a.account_id, o.reason from billing.cycle_account a
        join lateral (select x.* from billing.cycle_outcome x where x.organization_id = a.organization_id and x.cycle_id = a.cycle_id and x.account_id = a.account_id order by x.seq desc limit 1) o on true
       where a.cycle_id = ${cycleId} and a.expected and o.outcome = 'exception' order by o.created_at, a.account_id limit 50`);
    const readings = sql`
      select r.id from metering.reading r join metering.meter m on m.organization_id = r.organization_id and m.id = r.meter_id
      join lateral (select s.status, s.cleared from metering.reading_status s where s.organization_id = r.organization_id and s.reading_id = r.id order by s.seq desc limit 1) s on true
      where r.organization_id = ${env.orgA}
      order by r.read_at desc nulls last, r.recorded_at desc nulls last limit 50`;
    await run("readings list (migration 0046's reading_org_read_idx)", readings);

    // The procedures themselves, 20 calls each (the cycle is in `open`, with one outcome per account).
    const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1];
    const calls: Record<string, () => Promise<unknown>> = {
      progress: () => env.admin.billing.cycles.progress({ cycleId }),
      completeness: () => env.admin.billing.cycles.completeness({ cycleId }),
      accounts_page: () => env.admin.billing.cycles.accounts({ cycleId, limit: 50 } as never),
      readings_list: () => env.admin.metering.readings.list({ limit: 50 } as never),
    };
    for (const [name, fn] of Object.entries(calls)) {
      const ms: number[] = [];
      for (let i = 0; i < 20; i++) {
        const t = Date.now();
        await fn();
        ms.push(Date.now() - t);
      }
      log(`PROCEDURE ${name}: p95 ${p95(ms)} ms (median ${[...ms].sort((a, b) => a - b)[10]} ms)`);
    }
  }, 3_600_000);
});
