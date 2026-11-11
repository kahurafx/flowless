import type { Transaction } from "@flowless/db";
import { importBatch, importError, importFile, legacyMap, stagedRow } from "@flowless/db/schema/migration";
import { IMPORT_ENTITIES, canMoveImportBatch, importEntityOrder, type ImportBatchStatus, type ImportEntity } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { loaderFor, type EntityLoader } from "../../kernel/import-loader-registry";

/** Shared by the pipeline steps: the batch row, its one door for status moves, the failure exception, summary counts. */

export type BatchRow = typeof importBatch.$inferSelect;

/** What a step needs to run in a worker or a test: the organization and a tenant transaction. */
export interface PipelineContext {
  organizationId: string;
  withTenant<T>(fn: (tx: Transaction) => Promise<T>): Promise<T>;
}

export const batchFailureKey = (batchId: string) => `migration.batch:${batchId}`;

export async function batchRow(tx: Transaction, batchId: string, lock = false): Promise<BatchRow> {
  const query = tx.select().from(importBatch).where(eq(importBatch.id, batchId));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Import batch not found" });
  return row;
}

/** Moves a batch through the guard (the database enforces the same table). */
export async function moveBatch(tx: Transaction, row: BatchRow, to: ImportBatchStatus, patch: Partial<Pick<BatchRow, "mappings" | "validationRun" | "failureReason" | "committedAt" | "rolledBackAt">> = {}): Promise<BatchRow> {
  if (row.status !== to && !canMoveImportBatch(row.status, to)) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: `A ${row.status.replace("_", " ")} batch cannot become ${to.replace("_", " ")}` });
  }
  const [updated] = await tx
    .update(importBatch)
    .set({ ...patch, status: to, updatedAt: new Date() })
    .where(and(eq(importBatch.id, row.id), eq(importBatch.status, row.status)))
    .returning();
  if (!updated) throw new TRPCError({ code: "CONFLICT", message: "The batch changed while this ran; try again" });
  return updated;
}

/** NF-24: a batch that cannot continue is `failed` with the reason, and one open exception owned by whoever started it. */
export async function failBatch(ctx: PipelineContext, batchId: string, reason: string, title = "Data import failed"): Promise<void> {
  await ctx.withTenant(async (tx) => {
    const row = await batchRow(tx, batchId, true);
    if (row.status !== "failed") await moveBatch(tx, row, "failed", { failureReason: reason.slice(0, 1000) });
    await raiseException(tx, ctx.organizationId, {
      type: "IMPORT_FAILURE",
      source: "migration",
      title: `${title}: ${row.name}`,
      detail: reason.slice(0, 1000),
      subject: { kind: "import_batch", ref: batchId },
      ownerUserId: row.createdByUserId,
      dedupeKey: batchFailureKey(batchId),
    });
  });
}

export const clearBatchFailure = (tx: Transaction, batchId: string) => resolveByDedupeKey(tx, batchFailureKey(batchId), "The import went through");

/** The loader for an entity if one is registered and its module is licensed for the organization; otherwise why not. */
export async function usableLoader(tx: Transaction, entity: string, licensed?: readonly string[]): Promise<{ loader: EntityLoader } | { problem: string }> {
  const loader = loaderFor(entity);
  const label = IMPORT_ENTITIES.find((e) => e.key === entity)?.label ?? entity;
  if (!loader) return { problem: `Importing ${label.toLowerCase()} is not available yet` };
  if (loader.module !== "kernel" && !(licensed ?? (await loadEntitlements(tx))).includes(loader.module)) return { problem: `Importing ${label.toLowerCase()} needs the ${loader.module} module, which is not licensed` };
  return { loader };
}

export interface EntityCounts {
  entity: ImportEntity;
  label: string;
  /** Rows read from the files. */
  total: number;
  /** Read, not yet validated. */
  staged: number;
  /** Valid and not imported before: a commit would create them. */
  wouldCreate: number;
  /** Valid, but the legacy id was imported already: a commit skips them (Q-07). */
  alreadyImported: number;
  errors: number;
  committed: number;
  skipped: number;
  failed: number;
  rolledBack: number;
}

/** Counts per entity, computed from the staged rows and the legacy map on each read; nothing about them is stored. */
export async function entityCounts(tx: Transaction, batchId: string): Promise<EntityCounts[]> {
  const rows = await tx.execute<{ entity: ImportEntity; status: string; n: number; already: number }>(sql`
    select s.entity, s.status, count(*)::int as n,
           count(m.id) filter (where s.status = 'valid')::int as already
      from migration.staged_row s
      left join migration.legacy_map m
        on m.organization_id = s.organization_id and m.entity = s.entity and m.legacy_id = s.legacy_id and m.rolled_back_at is null
     where s.batch_id = ${batchId}
     group by s.entity, s.status`);
  const by = new Map<ImportEntity, EntityCounts>();
  for (const r of rows) {
    const c =
      by.get(r.entity) ??
      { entity: r.entity, label: IMPORT_ENTITIES[importEntityOrder(r.entity)]!.label, total: 0, staged: 0, wouldCreate: 0, alreadyImported: 0, errors: 0, committed: 0, skipped: 0, failed: 0, rolledBack: 0 };
    c.total += r.n;
    if (r.status === "staged") c.staged += r.n;
    if (r.status === "valid") {
      c.wouldCreate += r.n - r.already;
      c.alreadyImported += r.already;
    }
    if (r.status === "invalid") c.errors += r.n;
    if (r.status === "committed") c.committed += r.n;
    if (r.status === "skipped") c.skipped += r.n;
    if (r.status === "failed") c.failed += r.n;
    if (r.status === "rolled_back") c.rolledBack += r.n;
    by.set(r.entity, c);
  }
  return [...by.values()].sort((a, b) => importEntityOrder(a.entity) - importEntityOrder(b.entity));
}

export async function batchFiles(tx: Transaction, batchId: string) {
  return tx.select().from(importFile).where(eq(importFile.batchId, batchId)).orderBy(asc(importFile.entity), asc(importFile.part));
}

/** Errors that count now: problems with whole files, and the current validation run's. */
export async function fileErrorCount(tx: Transaction, batch: BatchRow): Promise<number> {
  const [r] = await tx.execute<{ n: number }>(sql`select count(*)::int as n from migration.import_error where batch_id = ${batch.id} and (stage = 'file' or run = ${batch.validationRun})`);
  return r?.n ?? 0;
}

/** Problems with whole files (a table that could not be placed or read). */
export async function fileProblemCount(tx: Transaction, batchId: string): Promise<number> {
  const [r] = await tx.execute<{ n: number }>(sql`select count(*)::int as n from migration.import_error where batch_id = ${batchId} and stage = 'file'`);
  return r?.n ?? 0;
}

export async function batchView(tx: Transaction, batchId: string) {
  const batch = await batchRow(tx, batchId);
  const [counts, files, fileErrors] = await Promise.all([entityCounts(tx, batchId), batchFiles(tx, batchId), fileErrorCount(tx, batch)]);
  const totals = counts.reduce(
    (t, c) => ({ rows: t.rows + c.total, errors: t.errors + c.errors, wouldCreate: t.wouldCreate + c.wouldCreate, alreadyImported: t.alreadyImported + c.alreadyImported, committed: t.committed + c.committed, failed: t.failed + c.failed }),
    { rows: 0, errors: 0, wouldCreate: 0, alreadyImported: 0, committed: 0, failed: 0 },
  );
  return {
    id: batch.id,
    name: batch.name,
    tier: batch.tier,
    status: batch.status,
    mappings: batch.mappings,
    failureReason: batch.failureReason,
    createdByUserId: batch.createdByUserId,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
    committedAt: batch.committedAt,
    rolledBackAt: batch.rolledBackAt,
    counts,
    totals,
    /** Errors found, including problems with whole files. */
    errorCount: fileErrors,
    files: files.map((f) => ({ id: f.id, fileId: f.fileId, fileName: f.fileName, sourceName: f.sourceName, entity: f.entity, part: f.part, rowCount: f.rowCount, headers: f.headers })),
  };
}

/** How many rows a batch holds in the given statuses, for guards. */
export async function countRows(tx: Transaction, batchId: string, statuses: readonly string[]): Promise<number> {
  const [r] = await tx.execute<{ n: number }>(sql`select count(*)::int as n from migration.staged_row where batch_id = ${batchId} and status in (${sql.join(statuses.map((s) => sql`${s}`), sql`, `)})`);
  return r?.n ?? 0;
}

export { importError, legacyMap, stagedRow };
