import { withTenant } from "@flowless/db";
import { todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readSetting } from "../../../kernel/config-store";
import { drainOutbox, replayEvents, type Consumer } from "../../../kernel/events";
import { runJobs } from "../../../kernel/jobs";
import { regionalSetting } from "../../../kernel/regional";
import { consumers, jobs } from "../../../wiring";
import { defaultWindow, recomputeOnDocumentIssued } from "../index";
import { FEB, setupNrwEnv, type NrwEnv } from "./test-support";

// B-10, B-14 and R-01: an ordinary invoice that changes the units of a window already computed (an actual bill truing up
// estimates, a month billed late, a bill of the latest or current month) reaches the water balance through the outbox and a
// grouped, delayed job. No manual recompute.

let env: NrwEnv;
beforeAll(async () => {
  env = await setupNrwEnv();
});
afterAll(() => env?.t.stop());
// Each test starts with no grouped job: one an earlier test already ran would hold this hour's key (in production a job runs
// only after its hour, when no event can still use that key).
beforeEach(() => env.t.admin.execute(sql`delete from kernel.job where idempotency_key like 'nrw.recompute:%'`));

const settle = async () => {
  await drainOutbox(env.t.app, consumers);
  for (let i = 0; i < 20; i++) if ((await runJobs(env.t.app, jobs, { batch: 50 })).claimed === 0) break;
};
const queued = () =>
  env.t.admin.execute<{ key: string; status: string; delayed: boolean; on_the_hour: boolean }>(
    sql`select idempotency_key as key, status, run_at > clock_timestamp() as delayed, run_at = date_trunc('hour', run_at, 'UTC') as on_the_hour from kernel.job where idempotency_key like 'nrw.recompute:%' order by idempotency_key`,
  );
/** The hour ends: the delayed jobs become due and run. */
const endTheHour = async () => {
  await env.t.admin.execute(sql`update kernel.job set run_at = clock_timestamp() where idempotency_key like 'nrw.recompute:hour:%' and status = 'queued'`);
  await settle();
};
const runs = async (dmaId: string, window = FEB) =>
  Number((await env.t.admin.execute<{ n: string }>(sql`select count(*)::text n from nrw.balance_run where dma_id = ${dmaId} and window_from = ${window.from} and window_to = ${window.to}`))[0]!.n);
const latest = async (dmaId: string) => (await env.admin.nrw.balance.list({ ...FEB })).find((b) => b.dmaId === dmaId)!;
const compute = (dmaId: string, window = FEB) => env.admin.nrw.balance.compute({ dmaId, ...window });

/** A DMA with an inlet measuring 1,000 units in February. */
async function dmaWithInlet(name: string) {
  const dma = await env.newDma(name);
  const inlet = await env.bulkMeter(dma, "inlet", 5_000);
  await env.readBulk(inlet.meter.id, 6_000, "2025-02-28");
  return dma;
}
const baseline = (period: string) => [{ period, kind: "actual" as const, dial: 100 }];
type Account = { accountId: string; category: string };
async function issue(a: Account, over: Record<string, unknown>, outcome = "issued") {
  const result = await env.admin.billing.invoices.issueUsage(env.billInput(a, over) as never);
  expect(result.outcome).toBe(outcome);
}

/** February estimated at 10 units, the balance computed on it, then March read at 130: 30 units over February and March. */
async function estimateThenActual() {
  const dma = await dmaWithInlet("Trued up");
  const a = await env.newAccount(dma);
  await issue(a, { period: "2025-02", reading: { units: 10 }, readings: baseline("2025-01") });
  await settle();
  await compute(dma);
  expect(await latest(dma)).toMatchObject({ billedEstimated: "10.000", billedMeteredActual: "0.000", nrwVolume: "990.000" });
  await env.t.admin.execute(sql`delete from kernel.job where idempotency_key like 'nrw.recompute:%'`);
  await issue(a, { period: "2025-03", reading: { dial: 130 }, readings: [...baseline("2025-01"), { period: "2025-02", kind: "estimate", units: 10 }] });
  await settle();
  expect(await runs(dma)).toBe(1); // not yet: the job waits for the hour to end
  expect(await queued()).toMatchObject([{ status: "queued", delayed: true, on_the_hour: true }]);
  await endTheHour();
  expect(await runs(dma)).toBe(2);
  return dma;
}

describe("an ordinary invoice reaches a computed window (B-10, B-14, R-01)", () => {
  it("by_period: the estimated units drop and the actual bill's share of the window replaces them", async () => {
    const dma = await estimateThenActual();
    // 30 units over 59 days, 28 of them in February.
    expect(await latest(dma)).toMatchObject({ billedEstimated: "0.000", billedMeteredActual: "14.237", nrwVolume: "985.763" });
  });

  it("none: the remainder is spread over both months, so the older window changes with no true-up line", async () => {
    const policy = async (tierScaling: "by_period" | "none") => {
      const current = (await env.admin.config.list()).find((s) => s.key === "billing.policy")!;
      await env.admin.config.set({ key: "billing.policy", value: { tierScaling }, expectedVersion: current.latestVersion });
    };
    await policy("none");
    try {
      const dma = await estimateThenActual();
      // The remainder, 20 units, over 59 days; the estimate stands.
      expect(await latest(dma)).toMatchObject({ billedEstimated: "10.000", billedMeteredActual: "9.492", nrwVolume: "980.508" });
    } finally {
      await policy("by_period");
    }
  });

  it.each(["hold", "skip"] as const)("a month left unbilled (%s) and billed late updates its window", async (disposition) => {
    const dma = await dmaWithInlet(`Late ${disposition}`);
    const a = await env.newAccount(dma);
    await issue(a, { period: "2025-02", reading: { dial: 112 }, readings: baseline("2025-01"), disposition }, disposition === "hold" ? "held" : "skipped");
    await settle();
    await compute(dma);
    expect(await latest(dma)).toMatchObject({ billedMeteredActual: "0.000", nrwVolume: "1000.000" });
    expect(await queued()).toEqual([]);
    await issue(a, { period: "2025-02", reading: { dial: 112 }, readings: baseline("2025-01") });
    await settle();
    expect(await queued()).toHaveLength(1);
    await endTheHour();
    expect(await latest(dma)).toMatchObject({ billedMeteredActual: "12.000", nrwVolume: "988.000" });
    expect(await runs(dma)).toBe(2);
  });

  it("groups an hour's bills into one job per window, which computes the DMAs that have a run when it runs, as of today", async () => {
    const half = { from: "2025-02-01", to: "2025-02-14" };
    const [one, two, never] = [await dmaWithInlet("First"), await dmaWithInlet("Second"), await dmaWithInlet("Never computed")];
    const accounts = [await env.newAccount(one), await env.newAccount(two), await env.newAccount(one), await env.newAccount(never)];
    const current = (await env.admin.config.list()).find((c) => c.key === "metering.bulk_schedules");
    await env.admin.config.set({ key: "metering.bulk_schedules", value: { schedules: [{ dmaId: one, everyDays: 30, startDate: "2025-01-01" }] }, expectedVersion: current?.latestVersion ?? 0 });
    await compute(one);
    await compute(one, half);
    const overdue = () => env.t.admin.execute<{ raised_at: string }>(sql`select raised_at::text from kernel.exception where type = 'NRW_BULK_READING_MISSING' and organization_id = ${env.orgA} and status in ('open', 'in_progress') order by raised_at`);
    const raised = await overdue();
    expect(raised.length).toBeGreaterThan(0);

    const hour = async () => (await env.t.admin.execute<{ h: string }>(sql`select date_trunc('hour', clock_timestamp(), 'UTC')::text h`))[0]!.h;
    const started = await hour();
    const bill = (a: Account) => issue(a, { period: "2025-02", reading: { dial: 110 }, readings: baseline("2025-01") });
    await bill(accounts[0]!);
    await settle();
    // The second DMA gets its first run only after the job was queued, and before its own bill arrives.
    await compute(two);
    for (const a of accounts.slice(1)) await bill(a);
    await settle();

    const jobsQueued = await queued();
    // Four bills, two windows (February and its first half): one job each, unless the clock hour turned mid-test.
    if ((await hour()) === started) expect(jobsQueued).toHaveLength(2);
    expect(jobsQueued.every((j) => j.delayed && j.on_the_hour)).toBe(true);

    // The job queued on an old day still judges overdue readings as of the day it runs.
    await env.t.admin.execute(sql`update kernel.job set payload = jsonb_set(payload, '{day}', '"2000-01-01"') where idempotency_key like 'nrw.recompute:hour:%'`);
    await endTheHour();
    expect(await latest(one)).toMatchObject({ billedMeteredActual: "20.000" });
    expect(await latest(two)).toMatchObject({ billedMeteredActual: "10.000" });
    expect([await runs(one), await runs(one, half), await runs(two), await runs(never)]).toEqual([2, 2, 2, 0]);
    expect(await overdue()).toEqual(raised);
  });

  it("a single-month bill of the latest or the current month updates its computed window, with no later pass or manual run", async () => {
    const dma = await env.newDma("Current");
    const { timeZone } = await withTenant(env.t.app, env.orgA, async (tx) => (await readSetting(tx, regionalSetting)).value);
    const today = todayIn(timeZone);
    const last = defaultWindow(today, null);
    const current = { from: `${today.slice(0, 7)}-01`, to: today };
    const previous = last.from.slice(0, 7);
    const beforeThat = defaultWindow(last.from, null).from.slice(0, 7);
    const month = today.slice(0, 7);
    const [a, b] = [await env.newAccount(dma), await env.newAccount(dma)];
    // The latest window is computed before its bill arrives: stale for good if that was its last daily pass.
    await compute(dma, last);
    await compute(dma, current);
    const billed = async (window: typeof last) => (await env.admin.nrw.balance.list(window)).find((r) => r.dmaId === dma)!.billedMeteredActual;
    const one = (window: typeof last) => [{ key: expect.stringContaining(`:${window.from}:${window.to}`), status: "queued", delayed: true, on_the_hour: true }];

    await issue(a, { period: previous, reading: { dial: 110 }, readings: baseline(beforeThat) });
    await settle();
    expect(await queued()).toMatchObject(one(last));
    await endTheHour();
    expect([await runs(dma, last), await runs(dma, current)]).toEqual([2, 1]);
    expect(await billed(last)).toBe("10.000");

    await env.t.admin.execute(sql`delete from kernel.job where idempotency_key like 'nrw.recompute:%'`);
    await issue(b, { period: month, reading: { dial: 110 }, readings: baseline(previous) });
    await settle();
    expect(await queued()).toMatchObject(one(current));
    await endTheHour();
    expect([await runs(dma, last), await runs(dma, current)]).toEqual([2, 2]);
    // The bill's 10 units are spread over the whole month; the window runs to today, so it holds that many days of them.
    const daysInMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate();
    expect(await billed(current)).toBe(((10 * Number(today.slice(8))) / daysInMonth).toFixed(3));
  });

  it("queues nothing for a bill that overlaps no computed window", async () => {
    const dma = await dmaWithInlet("Elsewhere in time");
    await compute(dma);
    // No test in this file computes a window in 2024.
    await issue(await env.newAccount(dma), { period: "2024-06", reading: { dial: 110 }, readings: baseline("2024-05") });
    await settle();
    expect(await queued()).toEqual([]);
  });

  it("queues nothing when the events are replayed", async () => {
    const dma = await dmaWithInlet("Replayed");
    await compute(dma);
    await issue(await env.newAccount(dma), { period: "2025-02", reading: { dial: 110 }, readings: baseline("2025-01") });
    await settle();
    expect(await queued()).not.toEqual([]);
    await env.t.admin.execute(sql`delete from kernel.job where idempotency_key like 'nrw.recompute:%'`);
    expect(await replayEvents(env.t.app, recomputeOnDocumentIssued as Consumer, { organizationId: env.orgA })).toBeGreaterThan(0);
    expect(await queued()).toEqual([]);
  });
});
