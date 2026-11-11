import { legacyMap, stagedRow } from "@flowless/db/schema/migration";
import { IMPORT_SOURCE, importEntityOrder, type ImportEntity } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { importEnv, type UserActionEnv } from "../../kernel/action-env";
import type { CommitContext } from "../../kernel/import-loader-registry";
import { batchRow, clearBatchFailure, moveBatch, usableLoader } from "./store";

/*
 * Rollback by batch id (Q-02). It removes only what this batch created (its live `legacy_map` rows), newest entity
 * first, through each loader's `rollback`, all in one transaction: either everything the batch made is gone or
 * nothing changed. It is refused, with the reason, when later data depends on the rows: a later batch imported
 * entities that come after these in the dependency order, or a loader reports blocked rows.
 */

const SHOWN = 8;

export async function rollbackBatch(env: UserActionEnv, batchId: string, reason: string) {
  const { tx } = env;
  const batch = await batchRow(tx, batchId, true);
  if (batch.status !== "committed" && batch.status !== "failed") {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Only a committed or failed batch can be rolled back; this one is ${batch.status.replace("_", " ")}` });
  }
  const mine = await tx.execute<{ entity: ImportEntity; n: number }>(sql`
    select entity, count(*)::int as n from migration.legacy_map where batch_id = ${batchId} and rolled_back_at is null group by entity`);
  const entities = mine.map((m) => m.entity).sort((a, b) => importEntityOrder(b) - importEntityOrder(a));

  // Later batches that built on this one.
  if (entities.length) {
    const lowest = Math.min(...entities.map(importEntityOrder));
    const later = await tx.execute<{ name: string; entity: ImportEntity }>(sql`
      select distinct b.name, m.entity
        from migration.import_batch b
        join migration.legacy_map m on m.batch_id = b.id and m.rolled_back_at is null
       where b.id <> ${batchId} and b.created_at > (select created_at from migration.import_batch where id = ${batchId}) and b.status <> 'rolled_back'`);
    const dependents = later.filter((l) => importEntityOrder(l.entity) > lowest);
    if (dependents.length) {
      const names = [...new Set(dependents.map((d) => `"${d.name}"`))].join(", ");
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Rollback refused: ${names} was imported after this batch and its ${[...new Set(dependents.map((d) => d.entity.replace("_", " ")))].join(", ")} depend on it. Roll that back first` });
    }
  }

  const cctx: CommitContext = {
    tx,
    organizationId: env.organizationId,
    batchId,
    source: IMPORT_SOURCE,
    actorUserId: env.actor.userId,
    env: importEnv(tx, env.organizationId, { userId: env.actor.userId }),
    async resolve(target, legacyId) {
      const [m] = await tx.select({ flowlessId: legacyMap.flowlessId }).from(legacyMap).where(and(eq(legacyMap.entity, target), eq(legacyMap.legacyId, legacyId), sql`${legacyMap.rolledBackAt} is null`));
      return m?.flowlessId ?? null;
    },
  };
  let removed = 0;
  for (const entity of entities) {
    const usable = await usableLoader(tx, entity);
    if ("problem" in usable) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Rollback refused: ${usable.problem}` });
    const items = await tx.select({ legacyId: legacyMap.legacyId, flowlessId: legacyMap.flowlessId }).from(legacyMap).where(and(eq(legacyMap.batchId, batchId), eq(legacyMap.entity, entity), sql`${legacyMap.rolledBackAt} is null`));
    const result = await usable.loader.rollback(tx, items, cctx);
    if (result.blocked.length) {
      const shown = result.blocked.slice(0, SHOWN).map((b) => `${b.legacyId} (${b.reason})`).join("; ");
      const more = result.blocked.length > SHOWN ? ` and ${result.blocked.length - SHOWN} more` : "";
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Rollback refused: ${result.blocked.length} ${entity.replace("_", " ")} row${result.blocked.length === 1 ? "" : "s"} have later data depending on them: ${shown}${more}` });
    }
    removed += items.length;
  }

  await tx.update(legacyMap).set({ rolledBackAt: new Date() }).where(and(eq(legacyMap.batchId, batchId), sql`${legacyMap.rolledBackAt} is null`));
  await tx.update(stagedRow).set({ status: "rolled_back" }).where(and(eq(stagedRow.batchId, batchId), eq(stagedRow.status, "committed")));
  await moveBatch(tx, batch, "rolled_back", { rolledBackAt: new Date() });
  await clearBatchFailure(tx, batchId);
  await env.audit({ action: "migration.rolled_back", subjectType: "import_batch", subjectId: batchId, before: { status: batch.status }, after: { status: "rolled_back", removed, reason } });
  return { batchId, removed, entities: entities.reverse() };
}
