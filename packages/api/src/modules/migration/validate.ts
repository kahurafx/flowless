import type { Transaction } from "@flowless/db";
import { importError, stagedRow } from "@flowless/db/schema/migration";
import { LEGACY_ID_COLUMN, importEntityOrder, type ImportEntity } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { chunks } from "../../kernel/chunk";
import type { EntityLoader, ImportRowIssue, ValidateContext } from "../../kernel/import-loader-registry";
import { applyMapping, templateColumns } from "./templates";
import { batchRow, entityCounts, moveBatch, usableLoader, type BatchRow, type PipelineContext } from "./store";
import type { UserActionEnv } from "../../kernel/action-env";

/*
 * Validation (Q-02) and the dry run. Validation runs the loader's `validate` on every staged row, a chunk per
 * transaction, and records `valid` or `invalid` with its errors; it never writes to the target. The dry run is a
 * read: per entity how many rows a commit would create, would skip as already imported (Q-07) and how many
 * have errors.
 */

const CHUNK = 500;

type RowResult =
  | { id: string; legacyId: string | null; status: "valid"; mapped: Record<string, unknown> }
  | { id: string; legacyId: string | null; status: "invalid"; issues: readonly ImportRowIssue[] };

/** Marks every still-staged row of an entity invalid for one reason (a missing loader or an unmapped column). */
async function failEntity(tx: Transaction, batch: BatchRow, entity: ImportEntity, message: string) {
  await tx.execute(sql`
    insert into migration.import_error (organization_id, batch_id, entity, staged_row_id, row_number, source_row, legacy_id, message, run, stage)
    select organization_id, batch_id, entity, id, row_number, source_row, legacy_id, ${message}, ${batch.validationRun}, 'validate'
      from migration.staged_row where batch_id = ${batch.id} and entity = ${entity} and status = 'staged'`);
  await tx.update(stagedRow).set({ status: "invalid" }).where(and(eq(stagedRow.batchId, batch.id), eq(stagedRow.entity, entity), eq(stagedRow.status, "staged")));
}

function makeContext(tx: Transaction, batch: BatchRow): ValidateContext {
  return {
    tx,
    organizationId: batch.organizationId,
    batchId: batch.id,
    async exists(entity, legacyId) {
      const [r] = await tx.execute<{ found: boolean }>(sql`
        select (
          exists (select 1 from migration.legacy_map where entity = ${entity} and legacy_id = ${legacyId} and rolled_back_at is null)
          or exists (select 1 from migration.staged_row where batch_id = ${batch.id} and entity = ${entity} and legacy_id = ${legacyId} and status in ('staged', 'valid', 'committed', 'skipped'))
        ) as found`);
      return r?.found === true;
    },
    async staged(entity, legacyId) {
      const [r] = await tx.select({ mapped: stagedRow.mapped }).from(stagedRow).where(and(eq(stagedRow.batchId, batch.id), eq(stagedRow.entity, entity), eq(stagedRow.legacyId, legacyId), eq(stagedRow.status, "valid")));
      return (r?.mapped as Record<string, unknown> | null | undefined) ?? null;
    },
    async resolve(entity, legacyId) {
      const [r] = await tx.execute<{ flowless_id: string }>(sql`select flowless_id from migration.legacy_map where entity = ${entity} and legacy_id = ${legacyId} and rolled_back_at is null`);
      return r?.flowless_id ?? null;
    },
  };
}

async function validateRow(loader: EntityLoader, mapping: Readonly<Record<string, string>>, row: typeof stagedRow.$inferSelect, ctx: ValidateContext): Promise<RowResult> {
  const values = applyMapping(loader, mapping, row.raw);
  const legacyId = values[LEGACY_ID_COLUMN] || null;
  const issues: ImportRowIssue[] = [];
  for (const column of templateColumns(loader)) {
    if (column.required && !values[column.key]) issues.push({ column: column.key, message: `${column.label} is required` });
  }
  if (issues.length) return { id: row.id, legacyId, status: "invalid", issues };
  const result = await loader.validate(values, ctx);
  return result.ok ? { id: row.id, legacyId, status: "valid", mapped: result.mapped } : { id: row.id, legacyId, status: "invalid", issues: result.errors.length ? result.errors : [{ message: "The row is not valid" }] };
}

async function saveResults(tx: Transaction, batch: BatchRow, entity: ImportEntity, rows: readonly (typeof stagedRow.$inferSelect)[], results: readonly RowResult[]) {
  const byId = new Map(rows.map((r) => [r.id, r] as const));
  const valid = results.filter((r): r is Extract<RowResult, { status: "valid" }> => r.status === "valid");
  const invalid = results.filter((r): r is Extract<RowResult, { status: "invalid" }> => r.status === "invalid");
  for (const [status, list] of [["valid", valid], ["invalid", invalid]] as const) {
    if (!list.length) continue;
    const payload = JSON.stringify(list.map((r) => ({ id: r.id, legacy_id: r.legacyId, mapped: status === "valid" ? (r as typeof valid[number]).mapped : null })));
    await tx.execute(sql`
      update migration.staged_row s set status = ${status}, legacy_id = x.legacy_id, mapped = x.mapped
        from jsonb_to_recordset(${payload}::jsonb) as x(id uuid, legacy_id text, mapped jsonb)
       where s.id = x.id and s.status = 'staged'`);
  }
  const errors = invalid.flatMap((r) =>
    r.issues.map((issue) => {
      const row = byId.get(r.id)!;
      return { organizationId: batch.organizationId, batchId: batch.id, entity, stagedRowId: r.id, rowNumber: row.rowNumber, sourceRow: row.sourceRow, legacyId: r.legacyId, column: issue.column ?? null, message: issue.message.slice(0, 500), run: batch.validationRun, stage: "validate" as const };
    }),
  );
  for (const group of chunks(errors, 2000)) await tx.insert(importError).values(group);
}

/** A legacy id twice in one entity of the batch is a mistake in the file: the later rows are invalid (Q-07). */
async function markDuplicates(tx: Transaction, batch: BatchRow, entity: ImportEntity) {
  const dup = sql`
    select id, row_number as rn, source_row, legacy_id,
           row_number() over (partition by legacy_id order by row_number) as nth,
           first_value(source_row) over (partition by legacy_id order by row_number) as first_row
      from migration.staged_row where batch_id = ${batch.id} and entity = ${entity} and status = 'valid'`;
  await tx.execute(sql`
    insert into migration.import_error (organization_id, batch_id, entity, staged_row_id, row_number, source_row, legacy_id, "column", message, run, stage)
    select ${batch.organizationId}::uuid, ${batch.id}::uuid, ${entity}, d.id, d.rn, d.source_row, d.legacy_id, ${LEGACY_ID_COLUMN},
           'Legacy ID ' || d.legacy_id || ' is already on row ' || d.first_row || ' of this file', ${batch.validationRun}, 'validate'
      from (${dup}) d where d.nth > 1`);
  await tx.execute(sql`update migration.staged_row set status = 'invalid' where id in (select id from (${dup}) d where d.nth > 1)`);
}

/**
 * Rows that belong together (the loader's `group`): a row of a group with an invalid row is invalid too, and the
 * loader's group check runs on every group whose rows are all valid. Group membership is read from the raw cells
 * through the mapping, so invalid rows are part of their group as well.
 */
async function checkGroups(tx: Transaction, batch: BatchRow, entity: ImportEntity, loader: EntityLoader, mapping: Readonly<Record<string, string>>) {
  const group = loader.group!;
  const rows = await tx.select().from(stagedRow).where(and(eq(stagedRow.batchId, batch.id), eq(stagedRow.entity, entity), inArray(stagedRow.status, ["valid", "invalid"]))).orderBy(asc(stagedRow.rowNumber));
  const groups = new Map<string, (typeof rows)[number][]>();
  for (const row of rows) {
    const key = (applyMapping(loader, mapping, row.raw)[group.key] ?? "").trim();
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const bad = new Map<string, { row: (typeof rows)[number]; column?: string; message: string }>();
  const vctx = makeContext(tx, batch);
  for (const [key, members] of groups) {
    const invalid = members.find((m) => m.status === "invalid");
    if (invalid) {
      for (const m of members) {
        if (m.status === "valid") bad.set(m.id, { row: m, message: `Row ${invalid.sourceRow} of the same ${group.key.replace(/_legacy_id$/, "").replace("_", " ")} (${key}) has a problem, so none of its rows can be imported` });
      }
      continue;
    }
    if (!group.check) continue;
    const issues = await group.check(members.map((m) => ({ rowNumber: m.rowNumber, legacyId: m.legacyId ?? "", mapped: (m.mapped ?? {}) as Record<string, unknown> })), vctx);
    for (const issue of issues) {
      const m = members.find((x) => x.legacyId === issue.legacyId) ?? members[0]!;
      if (!bad.has(m.id)) bad.set(m.id, { row: m, ...(issue.column ? { column: issue.column } : {}), message: issue.message });
    }
    // The other rows of a group with a problem are not imported either.
    if (issues.length) for (const m of members) if (!bad.has(m.id)) bad.set(m.id, { row: m, message: `Another row of ${key} has a problem (${issues[0]!.message}), so none of its rows can be imported` });
  }
  if (!bad.size) return;
  const ids = [...bad.keys()];
  for (const part of chunks(ids, 1000)) await tx.update(stagedRow).set({ status: "invalid" }).where(and(inArray(stagedRow.id, part), eq(stagedRow.status, "valid")));
  const errors = [...bad.values()].map(({ row, column, message }) => ({ organizationId: batch.organizationId, batchId: batch.id, entity, stagedRowId: row.id, rowNumber: row.rowNumber, sourceRow: row.sourceRow, legacyId: row.legacyId, column: column ?? null, message: message.slice(0, 500), run: batch.validationRun, stage: "validate" as const }));
  for (const part of chunks(errors, 2000)) await tx.insert(importError).values(part);
}

export interface ValidateSummary {
  skipped: boolean;
  valid: number;
  invalid: number;
}

export async function validateBatch(ctx: PipelineContext, batchId: string, options: { chunkSize?: number } = {}): Promise<ValidateSummary> {
  const size = options.chunkSize ?? CHUNK;
  const plan = await ctx.withTenant(async (tx) => {
    const batch = await batchRow(tx, batchId);
    if (batch.status !== "staged") return null;
    const entities = await tx.selectDistinct({ entity: stagedRow.entity }).from(stagedRow).where(and(eq(stagedRow.batchId, batchId), eq(stagedRow.status, "staged")));
    const headers = await tx.execute<{ entity: string; header: string }>(sql`select entity, header from migration.import_file f, jsonb_array_elements_text(f.headers) as header where f.batch_id = ${batchId}`);
    return { batch, entities: entities.map((e) => e.entity).sort((a, b) => importEntityOrder(a) - importEntityOrder(b)), headers };
  });
  if (!plan) return { skipped: true, valid: 0, invalid: 0 };
  const { batch } = plan;
  const present = new Map<string, Set<string>>();
  for (const h of plan.headers) present.set(h.entity, (present.get(h.entity) ?? new Set()).add(h.header));

  for (const entity of plan.entities) {
    const mapping = batch.mappings[entity] ?? {};
    const prep = await ctx.withTenant(async (tx) => {
      const usable = await usableLoader(tx, entity);
      if ("problem" in usable) {
        await failEntity(tx, batch, entity, usable.problem);
        return null;
      }
      const unmapped = templateColumns(usable.loader).filter((c) => c.required && !(mapping[c.key] !== undefined && present.get(entity)?.has(mapping[c.key]!)));
      if (unmapped.length) {
        await failEntity(tx, batch, entity, `Required ${unmapped.length === 1 ? "column is" : "columns are"} not mapped: ${unmapped.map((c) => c.label).join(", ")}`);
        return null;
      }
      return usable.loader;
    });
    if (!prep) continue;
    // Rows of one entity may refer to each other (areas to their parents): make every legacy id findable before any chunk is checked.
    const idHeader = mapping[LEGACY_ID_COLUMN];
    if (idHeader !== undefined) {
      await ctx.withTenant((tx) =>
        tx.execute(sql`update migration.staged_row set legacy_id = nullif(btrim(raw ->> ${idHeader}), '') where batch_id = ${batchId} and entity = ${entity} and status = 'staged'`),
      );
    }
    for (;;) {
      const more = await ctx.withTenant(async (tx) => {
        const rows = await tx.select().from(stagedRow).where(and(eq(stagedRow.batchId, batchId), eq(stagedRow.entity, entity), eq(stagedRow.status, "staged"))).orderBy(asc(stagedRow.rowNumber)).limit(size);
        if (!rows.length) return false;
        const vctx = makeContext(tx, batch);
        const results: RowResult[] = [];
        for (const row of rows) results.push(await validateRow(prep, mapping, row, vctx));
        await saveResults(tx, batch, entity, rows, results);
        return true;
      });
      if (!more) break;
    }
    await ctx.withTenant((tx) => markDuplicates(tx, batch, entity));
    if (prep.group) await ctx.withTenant((tx) => checkGroups(tx, batch, entity, prep, mapping));
  }

  return ctx.withTenant(async (tx) => {
    const row = await batchRow(tx, batchId, true);
    if (row.status === "staged") await moveBatch(tx, row, "validated");
    const counts = await entityCounts(tx, batchId);
    return { skipped: false, valid: counts.reduce((n, c) => n + c.wouldCreate + c.alreadyImported, 0), invalid: counts.reduce((n, c) => n + c.errors, 0) };
  });
}

/** Q-02: what committing would do now, per entity; moves a validated batch to `dry_run_ready`. Writes no target data. */
export async function dryRun(env: UserActionEnv, batchId: string) {
  const row = await batchRow(env.tx, batchId, true);
  if (row.status === "validated") {
    await moveBatch(env.tx, row, "dry_run_ready");
    await env.audit({ action: "migration.dry_run", subjectType: "import_batch", subjectId: batchId, before: { status: "validated" }, after: { status: "dry_run_ready" } });
  } else if (row.status !== "dry_run_ready" && row.status !== "committed" && row.status !== "failed" && row.status !== "rolled_back" && row.status !== "committing") {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Validate the batch before the dry run" });
  }
  const counts = await entityCounts(env.tx, batchId);
  return {
    batchId,
    status: row.status === "validated" ? ("dry_run_ready" as const) : row.status,
    entities: counts.map((c) => ({ entity: c.entity, label: c.label, total: c.total, wouldCreate: c.wouldCreate, wouldSkipAlreadyImported: c.alreadyImported, errors: c.errors })),
    totals: counts.reduce((t, c) => ({ wouldCreate: t.wouldCreate + c.wouldCreate, wouldSkipAlreadyImported: t.wouldSkipAlreadyImported + c.alreadyImported, errors: t.errors + c.errors }), { wouldCreate: 0, wouldSkipAlreadyImported: 0, errors: 0 }),
  };
}
