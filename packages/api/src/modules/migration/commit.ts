import type { Transaction } from "@flowless/db";
import { importError, legacyMap, stagedRow } from "@flowless/db/schema/migration";
import { IMPORT_SOURCE, importEntityOrder, type ImportEntity } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { importEnv, type UserActionEnv } from "../../kernel/action-env";
import { enqueueJob } from "../../kernel/jobs";
import type { CommitContext, CommitRow } from "../../kernel/import-loader-registry";
import { defineJob } from "../../kernel/jobs";
import { z } from "zod";
import { batchRow, clearBatchFailure, countRows, failBatch, fileProblemCount, moveBatch, usableLoader, type BatchRow, type PipelineContext } from "./store";

/*
 * Commit (Q-02, Q-03, Q-05, Q-07). `requestCommit` (a procedure) checks the gates and queues the job. The job
 * commits entity by entity in dependency order, a chunk of rows per tenant transaction: the chunk's target rows,
 * its `legacy_map` entries and its staged-row statuses commit together or not at all, so a crash leaves whole
 * chunks and running again carries on with the rows not yet `committed` or `skipped`. A legacy id already in the
 * map is skipped, which is also what makes a repeat or a concurrent run harmless.
 */

const CHUNK = 500;

export const commitInput = z.object({ batchId: z.uuid(), allowErrors: z.boolean().default(false) });

/** Gates and queues. A batch with errors commits only when the caller says to leave the invalid rows out. */
export async function requestCommit(env: UserActionEnv, input: z.infer<typeof commitInput>) {
  const batch = await batchRow(env.tx, input.batchId, true);
  if (batch.status === "committing") return { queued: false as const, status: batch.status };
  if (batch.status !== "dry_run_ready" && batch.status !== "failed") {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: batch.status === "validated" ? "Run the dry run and check it before committing" : `A ${batch.status.replace("_", " ")} batch cannot be committed` });
  }
  if (batch.status === "dry_run_ready") {
    const errors = (await countRows(env.tx, batch.id, ["invalid"])) + (await fileProblemCount(env.tx, batch.id));
    if (errors > 0 && !input.allowErrors) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: `${errors} problem${errors === 1 ? "" : "s"} found. Download the error report, fix the file, or commit leaving those rows out` });
    }
  } else if ((await countRows(env.tx, batch.id, ["valid", "failed", "committed", "skipped"])) === 0) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This batch has nothing to commit" });
  }
  await moveBatch(env.tx, batch, "committing", { failureReason: null });
  await enqueueJob(env.tx, env.organizationId, commitJob, { batchId: batch.id }, { createdByUserId: env.actor.userId });
  await env.audit({ action: "migration.commit_requested", subjectType: "import_batch", subjectId: batch.id, before: { status: batch.status }, after: { status: "committing", allowErrors: input.allowErrors } });
  return { queued: true as const, status: "committing" as const };
}

export interface CommitSummary {
  skipped: boolean;
  created: number;
  alreadyImported: number;
  failed: number;
  chunks: number;
}

interface Settled {
  id: string;
  status: "committed" | "skipped" | "failed";
  flowlessId: string | null;
}

async function settle(tx: Transaction, settled: readonly Settled[]) {
  if (!settled.length) return;
  const payload = JSON.stringify(settled.map((s) => ({ id: s.id, status: s.status, flowless_id: s.flowlessId })));
  await tx.execute(sql`
    update migration.staged_row s set status = x.status, flowless_id = x.flowless_id
      from jsonb_to_recordset(${payload}::jsonb) as x(id uuid, status text, flowless_id text)
     where s.id = x.id`);
}

export async function commitBatch(
  ctx: PipelineContext,
  batchId: string,
  options: { chunkSize?: number; /** After each chunk has committed; a seam for tests to stop a run part way. */ afterChunk?: (entity: ImportEntity, index: number) => void | Promise<void> } = {},
): Promise<CommitSummary> {
  const size = options.chunkSize ?? CHUNK;
  const summary: CommitSummary = { skipped: false, created: 0, alreadyImported: 0, failed: 0, chunks: 0 };
  const start = await ctx.withTenant(async (tx) => {
    const batch = await batchRow(tx, batchId);
    if (batch.status !== "committing") return null;
    const entities = await tx.selectDistinct({ entity: stagedRow.entity }).from(stagedRow).where(and(eq(stagedRow.batchId, batchId), inArray(stagedRow.status, ["valid", "failed"])));
    return { batch, entities: entities.map((e) => e.entity).sort((a, b) => importEntityOrder(a) - importEntityOrder(b)) };
  });
  if (!start) return { ...summary, skipped: true };
  for (const entity of start.entities) {
    const usable = await ctx.withTenant((tx) => usableLoader(tx, entity));
    if ("problem" in usable) {
      await failBatch(ctx, batchId, usable.problem, "Data import stopped");
      return summary;
    }
    const { loader } = usable;
    let lastRow = 0;
    let index = 0;
    const seen = new Set<string>();
    for (;;) {
      const done = await ctx.withTenant(async (tx) => {
        const current = await batchRow(tx, batchId, true);
        if (current.status !== "committing") return "stop" as const;
        const page = await tx
          .select()
          .from(stagedRow)
          .where(and(eq(stagedRow.batchId, batchId), eq(stagedRow.entity, entity), inArray(stagedRow.status, ["valid", "failed"]), gt(stagedRow.rowNumber, lastRow)))
          .orderBy(asc(stagedRow.rowNumber))
          .limit(size);
        if (!page.length) return "done" as const;
        lastRow = page[page.length - 1]!.rowNumber;
        let rows = page.filter((r) => !seen.has(r.id));
        // A group (the lines of one invoice) is never split across chunks: bring in the rest of every group the page touches.
        if (loader.group && rows.length) {
          const key = loader.group.key;
          const values = [...new Set(rows.map((r) => String((r.mapped as Record<string, unknown> | null)?.[key] ?? "")))];
          const groupValue = sql<string>`${stagedRow.mapped} ->> ${key}`;
          const extra = await tx
            .select()
            .from(stagedRow)
            .where(and(eq(stagedRow.batchId, batchId), eq(stagedRow.entity, entity), inArray(stagedRow.status, ["valid", "failed"]), inArray(groupValue, values)))
            .orderBy(asc(stagedRow.rowNumber));
          const have = new Set(rows.map((r) => r.id));
          rows = [...rows, ...extra.filter((r) => !have.has(r.id) && !seen.has(r.id))].sort((a, b) => a.rowNumber - b.rowNumber);
        }
        if (!rows.length) return "more" as const;
        for (const r of rows) seen.add(r.id);
        await commitChunk(tx, current, entity, rows, loader, summary);
        return "more" as const;
      });
      if (done === "stop") return summary;
      if (done === "done") break;
      summary.chunks += 1;
      await options.afterChunk?.(entity, index++);
    }
    const failed = await ctx.withTenant((tx) => countRows(tx, batchId, ["failed"]));
    if (failed > 0) {
      summary.failed = failed;
      await failBatch(ctx, batchId, `${failed} row${failed === 1 ? "" : "s"} of ${entity.replace("_", " ")} could not be created. See the error report; fix the cause and commit again to retry them`, "Data import stopped");
      return summary;
    }
  }

  await ctx.withTenant(async (tx) => {
    const row = await batchRow(tx, batchId, true);
    if (row.status !== "committing") return;
    await moveBatch(tx, row, "committed", { committedAt: new Date() });
    await clearBatchFailure(tx, batchId);
  });
  return summary;
}

async function commitChunk(tx: Transaction, batch: BatchRow, entity: ImportEntity, rows: readonly (typeof stagedRow.$inferSelect)[], loader: import("../../kernel/import-loader-registry").EntityLoader, summary: CommitSummary) {
  const legacyIds = rows.map((r) => r.legacyId!).filter(Boolean);
  const existing = new Map(
    (await tx.select({ legacyId: legacyMap.legacyId, flowlessId: legacyMap.flowlessId }).from(legacyMap).where(and(eq(legacyMap.entity, entity), inArray(legacyMap.legacyId, legacyIds), sql`${legacyMap.rolledBackAt} is null`))).map((m) => [m.legacyId, m.flowlessId] as const),
  );
  const settled: Settled[] = [];
  const todo: { row: typeof stagedRow.$inferSelect; commit: CommitRow }[] = [];
  for (const row of rows) {
    const found = existing.get(row.legacyId!);
    if (found !== undefined) {
      settled.push({ id: row.id, status: "skipped", flowlessId: found });
      summary.alreadyImported += 1;
    } else todo.push({ row, commit: { rowNumber: row.rowNumber, legacyId: row.legacyId!, mapped: row.mapped ?? {} } });
  }
  if (todo.length) {
    const cctx: CommitContext = {
      tx,
      organizationId: batch.organizationId,
      batchId: batch.id,
      source: IMPORT_SOURCE,
      actorUserId: batch.createdByUserId,
      env: importEnv(tx, batch.organizationId, { userId: batch.createdByUserId }),
      async resolve(target, legacyId) {
        const [m] = await tx.select({ flowlessId: legacyMap.flowlessId }).from(legacyMap).where(and(eq(legacyMap.entity, target), eq(legacyMap.legacyId, legacyId), sql`${legacyMap.rolledBackAt} is null`));
        return m?.flowlessId ?? null;
      },
    };
    const results = await loader.commit(tx, todo.map((t) => t.commit), cctx);
    if (results.length !== todo.length || results.some((r, i) => r.legacyId !== todo[i]!.commit.legacyId)) {
      throw new Error(`The ${entity} loader must answer once for each row, in order`);
    }
    const maps: (typeof legacyMap.$inferInsert)[] = [];
    const errors: (typeof importError.$inferInsert)[] = [];
    results.forEach((r, i) => {
      const { row } = todo[i]!;
      if ("error" in r) {
        settled.push({ id: row.id, status: "failed", flowlessId: null });
        errors.push({ organizationId: batch.organizationId, batchId: batch.id, entity, stagedRowId: row.id, rowNumber: row.rowNumber, sourceRow: row.sourceRow, legacyId: row.legacyId, message: r.error.slice(0, 500), run: batch.validationRun, stage: "commit" });
        summary.failed += 1;
      } else {
        settled.push({ id: row.id, status: "committed", flowlessId: r.flowlessId });
        maps.push({ organizationId: batch.organizationId, entity, legacyId: r.legacyId, flowlessId: r.flowlessId, batchId: batch.id });
        summary.created += 1;
      }
    });
    if (maps.length) await tx.insert(legacyMap).values(maps);
    if (errors.length) await tx.insert(importError).values(errors);
  }
  await settle(tx, settled);
}

/** Runs the commit as a job. Gives up (batch `failed`, exception with owner) when the last attempt throws, instead of leaving it `committing`. */
export const commitJob = defineJob({
  type: "migration.commit",
  module: "migration",
  label: "Data import commit",
  maxAttempts: 3,
  schema: z.object({ batchId: z.uuid() }),
  async run(ctx, { batchId }) {
    try {
      return await commitBatch(ctx, batchId);
    } catch (error) {
      if (ctx.attempt >= 3) {
        await failBatch(ctx, batchId, `The commit stopped after ${ctx.attempt} attempts: ${error instanceof Error ? error.message : String(error)}`, "Data import stopped");
        return { gaveUp: true };
      }
      throw error;
    }
  },
});
