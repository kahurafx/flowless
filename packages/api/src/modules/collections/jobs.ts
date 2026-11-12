import { withTenant, type Database } from "@flowless/db";
import { todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { systemEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { defineJob, enqueueJob } from "../../kernel/jobs";
import { regionalSetting } from "../../kernel/regional";
import { checkCommitments } from "./commitments";
import { runEvaluation } from "./evaluate";
import { rulesSetting } from "./settings";

/**
 * The daily evaluation of one organization (D-01, D-02). Idempotent: running it again the same day creates
 * nothing new (open tasks are kept, a closed one waits out its repeat period, a commitment's terminal event is
 * unique). While the rules are not enabled only the commitment check runs, so a promise still defaults.
 * A failure is retried and then becomes a JOB_FAILURE exception with an owner and an age (NF-24).
 */
export const evaluateJob = defineJob({
  type: "collections.evaluate",
  module: "collections",
  label: "Daily collections run",
  maxAttempts: 3,
  schema: z.object({ day: z.iso.date() }),
  async run(ctx, { day }) {
    return ctx.withTenant(async (tx) => {
      const env = systemEnv(tx, ctx.organizationId);
      if ((await readSetting(tx, rulesSetting)).value.enabled) {
        // The job's result is stored as JSON: counts only (the per-account hits hold bigint amounts and live on the tasks).
        const result = await runEvaluation(env, { trigger: "schedule", asOf: day });
        return { ...result, hits: undefined };
      }
      return { commitments: await checkCommitments(env, day) };
    });
  },
});

/**
 * Queues today's run (in each organization's own time zone) for every organization licensed for Collections.
 * The job key is the day, so calling it every minute queues one job per organization per day. Called by
 * `apps/worker`. Returns how many jobs were newly queued.
 */
export async function scheduleCollections(db: Database, now: Date = new Date(), { batch = 100 }: { batch?: number } = {}): Promise<number> {
  let queued = 0;
  let after: string | null = null;
  for (;;) {
    const orgs: { organization_id: string }[] = await db.execute(sql`select * from collections.evaluation_organizations(${after}::uuid, ${batch})`);
    for (const { organization_id: organizationId } of orgs) {
      queued += await withTenant(db, organizationId, async (tx) => {
        const day = todayIn((await readSetting(tx, regionalSetting)).value.timeZone, now);
        const key = `collections.evaluate:${day}`;
        const before = await tx.execute<{ id: string }>(sql`select id from kernel.job where type = ${evaluateJob.type} and idempotency_key = ${key}`);
        if (before.length) return 0;
        await enqueueJob(tx, organizationId, evaluateJob, { day }, { idempotencyKey: key });
        return 1;
      });
    }
    if (orgs.length < batch) return queued;
    after = orgs[orgs.length - 1]!.organization_id;
  }
}
