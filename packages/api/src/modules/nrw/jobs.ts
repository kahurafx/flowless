import { withTenant, type Database } from "@flowless/db";
import { todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { systemEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { defineJob, enqueueJob } from "../../kernel/jobs";
import { regionalSetting } from "../../kernel/regional";
import { computeBalances } from "./balance";
import { syncNrwExceptions } from "./exceptions";
import { nrwScheduleSetting } from "./settings";

/**
 * One organization's daily NRW pass (R-01, NF-24): computes the balances when the schedule says so (a failure is retried and then
 * becomes a JOB_FAILURE exception with an owner and an age) and always re-evaluates the NRW exceptions, which resolve by themselves
 * when the condition clears. Safe to run again: a balance whose inputs did not change is not stored twice.
 */
export const computeJob = defineJob({
  type: "nrw.compute",
  module: "nrw",
  label: "Daily water balance run",
  maxAttempts: 3,
  schema: z.object({
    day: z.iso.date(),
    compute: z.boolean().default(true),
    /** Recompute exactly this window, for these DMAs when named (queued when a correction lands in a window already computed); the default window otherwise. `day` stays today. */
    window: z.object({ from: z.iso.date(), to: z.iso.date(), dmaIds: z.array(z.uuid()).optional() }).optional(),
  }),
  async run(ctx, { day, compute, window }) {
    return ctx.withTenant(async (tx) => {
      const env = systemEnv(tx, ctx.organizationId);
      const computed = window ? await computeBalances(env, { trigger: "schedule", today: day, from: window.from, to: window.to, ...(window.dmaIds ? { dmaIds: window.dmaIds } : {}) }) : compute ? await computeBalances(env, { trigger: "schedule", today: day }) : null;
      const exceptions = await syncNrwExceptions(env, day);
      return { window: computed?.window ?? null, stored: computed?.balances.filter((b) => !b.replayed).length ?? 0, unchanged: computed?.balances.filter((b) => b.replayed).length ?? 0, exceptions };
    });
  },
});

/**
 * Queues today's pass (in each organization's own time zone) for every organization licensed for NRW. The job key is the day, so
 * calling it every minute queues one job per organization per day. `off`: exceptions only. `monthly`: balances from the chosen
 * day of the month, re-evaluated daily (stored only when the inputs changed since the newest run). `on_new_readings`: balances every day (stored only when something
 * changed). Called by `apps/worker`; returns how many jobs were newly queued.
 */
export async function scheduleNrw(db: Database, now: Date = new Date(), { batch = 100 }: { batch?: number } = {}): Promise<number> {
  let queued = 0;
  let after: string | null = null;
  for (;;) {
    const orgs: { organization_id: string }[] = await db.execute(sql`select * from nrw.balance_organizations(${after}::uuid, ${batch})`);
    for (const { organization_id: organizationId } of orgs) {
      queued += await withTenant(db, organizationId, async (tx) => {
        const day = todayIn((await readSetting(tx, regionalSetting)).value.timeZone, now);
        const key = `nrw.compute:${day}`;
        const before = await tx.execute<{ id: string }>(sql`select id from kernel.job where type = ${computeJob.type} and idempotency_key = ${key}`);
        if (before.length) return 0;
        const schedule = (await readSetting(tx, nrwScheduleSetting)).value;
        let compute = false;
        if (schedule.mode === "on_new_readings") compute = true;
        // Monthly: from the chosen day the latest window is re-evaluated every day, not computed once. The computation appends a run only when
        // its inputs differ from the newest run's, so a late bill, a correction or a new reading shows up and an unchanged window adds nothing.
        else if (schedule.mode === "monthly" && Number(day.slice(8, 10)) >= schedule.dayOfMonth) compute = true;
        await enqueueJob(tx, organizationId, computeJob, { day, compute }, { idempotencyKey: key });
        return 1;
      });
    }
    if (orgs.length < batch) return queued;
    after = orgs[orgs.length - 1]!.organization_id;
  }
}
