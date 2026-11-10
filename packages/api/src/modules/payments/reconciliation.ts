import { withTenant, type Database, type Transaction } from "@flowless/db";
import { reconciliationItem, reconciliationResolution, reconciliationRun } from "@flowless/db/schema/payments";
import { RECONCILIATION_KINDS, todayIn, type ReconciliationKind } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { UserActionEnv } from "../../kernel/action-env";
import { systemEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { defineJob, enqueueJob } from "../../kernel/jobs";
import { openDedupeKeys, openExceptionsByKey, resolveByDedupeKey } from "../../kernel/exception-store";
import { regionalSetting } from "../../kernel/regional";
import { addDays, dayInput, keyPrefix, reconcileDay } from "./reconcile";
import { exceptionKey, isAcceptable } from "./reconcile-core";

/*
 * The reconciliation use cases around `reconcileDay` (P-08): the scheduled job, the scheduler
 * the worker calls, run listing and detail, the daily summary, and staff acceptance of a
 * discrepancy with a reason (audited; ledger discrepancies cannot be accepted, they are repaired).
 */

/** Queued once per organization and day by `scheduleReconciliation`; also the unit a re-run uses. */
export const reconcileDayJob = defineJob({
  type: "payments.reconcile_day",
  module: "payments",
  label: "Daily payment reconciliation",
  maxAttempts: 3,
  schema: z.object({ day: dayInput }),
  async run(ctx, { day }) {
    return ctx.withTenant((tx) => reconcileDay(systemEnv(tx, ctx.organizationId), { day, trigger: "schedule" }));
  },
});

/**
 * Queues yesterday's reconciliation (in each organization's own time zone) for every organization
 * licensed for Payments. Idempotent: the job key is the day, so calling it every hour queues one
 * job per organization per day. Called by `apps/worker`. Returns how many jobs were newly queued.
 */
export async function scheduleReconciliation(db: Database, now: Date = new Date(), { batch = 100 }: { batch?: number } = {}): Promise<number> {
  let queued = 0;
  let after: string | null = null;
  for (;;) {
    const orgs: { organization_id: string }[] = await db.execute(sql`select * from payments.reconciliation_organizations(${after}::uuid, ${batch})`);
    for (const { organization_id: organizationId } of orgs) {
      queued += await withTenant(db, organizationId, async (tx) => {
        const timeZone = (await readSetting(tx, regionalSetting)).value.timeZone;
        const day = addDays(todayIn(timeZone, now), -1);
        const key = `payments.reconcile:${day}`;
        const before = await tx.execute<{ id: string }>(sql`select id from kernel.job where type = ${reconcileDayJob.type} and idempotency_key = ${key}`);
        if (before.length) return 0;
        await enqueueJob(tx, organizationId, reconcileDayJob, { day }, { idempotencyKey: key });
        return 1;
      });
    }
    if (orgs.length < batch) return queued;
    after = orgs[orgs.length - 1]!.organization_id;
  }
}

// ---- reads ----

export const runsInput = z.object({ from: dayInput.optional(), to: dayInput.optional(), limit: z.number().int().min(1).max(200).default(50) });

const runColumns = {
  id: reconciliationRun.id,
  day: reconciliationRun.day,
  runNo: reconciliationRun.runNo,
  trigger: reconciliationRun.trigger,
  actorUserId: reconciliationRun.actorUserId,
  providerSources: reconciliationRun.providerSources,
  providerTotal: reconciliationRun.providerTotal,
  flowlessTotal: reconciliationRun.flowlessTotal,
  ledgerTotal: reconciliationRun.ledgerTotal,
  summary: reconciliationRun.summary,
  startedAt: reconciliationRun.startedAt,
  finishedAt: reconciliationRun.finishedAt,
};

export async function listRuns(tx: Transaction, input: z.infer<typeof runsInput>) {
  return tx
    .select(runColumns)
    .from(reconciliationRun)
    .where(and(input.from ? gte(reconciliationRun.day, input.from) : undefined, input.to ? lte(reconciliationRun.day, input.to) : undefined))
    .orderBy(desc(reconciliationRun.day), desc(reconciliationRun.runNo))
    .limit(input.limit);
}

export const runDetailInput = z.object({ runId: z.uuid(), kinds: z.array(z.enum(RECONCILIATION_KINDS)).optional(), problemsOnly: z.boolean().default(false), limit: z.number().int().min(1).max(1000).default(500) });

/** A run with its items; each open problem shows its exception's owner and age (NF-24). */
export async function runDetail(tx: Transaction, input: z.infer<typeof runDetailInput>) {
  const [run] = await tx.select(runColumns).from(reconciliationRun).where(eq(reconciliationRun.id, input.runId));
  if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "Reconciliation run not found" });
  const items = await tx
    .select()
    .from(reconciliationItem)
    .where(
      and(
        eq(reconciliationItem.runId, run.id),
        input.kinds ? inArray(reconciliationItem.kind, input.kinds) : undefined,
        input.problemsOnly ? sql`${reconciliationItem.kind} not in ('matched', 'unverified')` : undefined,
      ),
    )
    .orderBy(asc(reconciliationItem.kind), asc(reconciliationItem.key))
    .limit(input.limit);
  const exceptions = await openExceptionsByKey(tx, items.map((i) => exceptionKey(run.day, i.key)));
  return {
    run,
    items: items.map((i) => {
      const e = exceptions.get(exceptionKey(run.day, i.key));
      return { ...i, exception: e ? { id: e.id, ownerUserId: e.ownerUserId, status: e.status, ageHours: Math.floor((Date.now() - e.raisedAt.getTime()) / 3_600_000) } : null };
    }),
  };
}

export const summaryInput = z.object({ from: dayInput.optional(), to: dayInput.optional() });

/** One line per day: the newest run's totals, counts and how many exceptions are still open (default: the last 14 days). */
export async function dailySummary(tx: Transaction, input: z.infer<typeof summaryInput>, today: string) {
  const to = input.to ?? today;
  const from = input.from ?? addDays(to, -13);
  const runs = await tx.execute<{ id: string }>(sql`
    select distinct on (day) id from payments.reconciliation_run where day between ${from}::date and ${to}::date order by day desc, run_no desc`);
  const rows = runs.length ? await tx.select(runColumns).from(reconciliationRun).where(inArray(reconciliationRun.id, runs.map((r) => r.id))).orderBy(desc(reconciliationRun.day)) : [];
  const open = new Map<string, number>();
  for (const key of await openDedupeKeys(tx, "payments.recon:")) {
    const day = key.split(":")[2];
    if (day && day >= from && day <= to) open.set(day, (open.get(day) ?? 0) + 1);
  }
  return rows.map((r) => ({
    ...r,
    openExceptions: open.get(r.day) ?? 0,
    discrepancies: Object.entries((r.summary as { counts?: Record<string, number> }).counts ?? {}).reduce((s, [k, n]) => s + (k === "matched" || k === "unverified" ? 0 : n), 0),
  }));
}

// ---- acceptance ----

export const acceptInput = z.object({ day: dayInput, itemKey: z.string().min(1).max(300), reason: z.string().trim().min(1, "Say why").max(500) });

/**
 * Staff accept a discrepancy of a day with a reason: recorded append-only, audited, and the
 * exception resolves. Re-running the day then does not raise it again, and a payment whose only
 * discrepancy was accepted can move to `reconciled`. Ledger discrepancies cannot be accepted.
 */
export async function acceptDiscrepancy(env: UserActionEnv, input: z.infer<typeof acceptInput>) {
  const { tx } = env;
  const [run] = await tx.select({ id: reconciliationRun.id }).from(reconciliationRun).where(eq(reconciliationRun.day, input.day)).orderBy(desc(reconciliationRun.runNo)).limit(1);
  const [item] = run ? await tx.select().from(reconciliationItem).where(and(eq(reconciliationItem.runId, run.id), eq(reconciliationItem.key, input.itemKey))) : [];
  if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "That reconciliation item is not in the latest run of the day" });
  const kind = item.kind as ReconciliationKind;
  if (!isAcceptable(kind)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: kind === "matched" || kind === "unverified" ? "Nothing to accept: it is not a discrepancy" : "Ledger discrepancies are repaired (post again or reverse), not accepted" });
  const inserted = await tx
    .insert(reconciliationResolution)
    .values({ organizationId: env.organizationId, day: input.day, itemKey: input.itemKey, kind, reason: input.reason, actorUserId: env.actor.userId })
    .onConflictDoNothing()
    .returning({ id: reconciliationResolution.id });
  if (inserted.length === 0) throw new TRPCError({ code: "CONFLICT", message: "That discrepancy was already accepted" });
  await resolveByDedupeKey(tx, exceptionKey(input.day, input.itemKey), `Accepted: ${input.reason}`);
  await env.audit({ action: "payments.reconciliation_accepted", subjectType: "reconciliation", subjectId: item.id, reason: input.reason, after: { day: input.day, itemKey: input.itemKey, kind, difference: item.difference.toString() } });
  return { day: input.day, itemKey: input.itemKey, kind };
}

export { keyPrefix };
