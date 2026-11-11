import { file } from "@flowless/db";
import { importError, importFile, stagedRow } from "@flowless/db/schema/migration";
import { IMPORT_ENTITIES, isImportEntity, tierAllows, type ImportEntity } from "@flowless/shared-types";
import { and, asc, eq, sql } from "drizzle-orm";
import { chunks } from "../../kernel/chunk";
import { loadEntitlements } from "../../kernel/entitlement-store";
import type { Storage } from "../../kernel/storage";
import { MAX_ROWS_PER_TABLE, candidateStems, normalizeHeader, parseUpload, type ParsedTable } from "./parse";
import { autoMapping } from "./templates";
import { batchRow, failBatch, moveBatch, usableLoader, type PipelineContext } from "./store";

/*
 * Staging (Q-01, Q-02). The batch's files are the uploaded files of the file subject `import_batch` with the batch
 * id (the kernel file service does the chunked upload: several files per batch, each up to its size limit; a big
 * table is split into parts that each repeat the header). Staging reads each file into tables, works out which
 * entity each table is, and stores every row as read. One transaction per table, so a crash resumes at the next
 * table; rows are numbered on across the parts of an entity in file-name order.
 */

export const BATCH_SUBJECT = "import_batch";
const ROWS_PER_INSERT = 1000;

/** The entity a table is, by explicit choice or by its sheet, member or file name ("customers_002.csv" is customers). */
export function inferEntity(fileName: string, sourceName: string, explicit?: ImportEntity): ImportEntity | null {
  if (explicit) return explicit;
  for (const stem of candidateStems(fileName, sourceName)) {
    const hit = IMPORT_ENTITIES.find((e) => normalizeHeader(e.key) === stem || normalizeHeader(e.label) === stem);
    if (hit) return hit.key;
  }
  return null;
}

export interface StageSummary {
  skipped: boolean;
  tables: number;
  rows: number;
  fileErrors: string[];
}

interface FileProblem {
  fileName: string;
  message: string;
}

export async function stageBatch(
  ctx: PipelineContext,
  storage: Storage,
  batchId: string,
  options: { /** File id to entity, for files that cannot be told by name. */ entities?: Record<string, string> } = {},
): Promise<StageSummary> {
  const begin = await ctx.withTenant(async (tx) => {
    const batch = await batchRow(tx, batchId);
    if (batch.status !== "uploading") return null;
    const files = await tx
      .select()
      .from(file)
      .where(and(eq(file.subjectKind, BATCH_SUBJECT), eq(file.subjectId, batchId), eq(file.status, "uploaded")))
      .orderBy(asc(file.fileName), asc(file.id));
    return { batch, files, licensed: await loadEntitlements(tx) };
  });
  if (!begin) return { skipped: true, tables: 0, rows: 0, fileErrors: [] };
  const { batch, files, licensed } = begin;

  const problems: FileProblem[] = [];
  let tables = 0;
  let rows = 0;
  if (files.length === 0) problems.push({ fileName: "", message: "No files were uploaded to this batch" });

  for (const f of files) {
    const bytes = await storage.get(f.storageKey);
    if (!bytes) {
      problems.push({ fileName: f.fileName, message: "The file's contents are not available; upload it again" });
      continue;
    }
    let parsed: ParsedTable[];
    try {
      parsed = await parseUpload(f.fileName, bytes);
    } catch (error) {
      problems.push({ fileName: f.fileName, message: `The file could not be read: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    if (parsed.length === 0) problems.push({ fileName: f.fileName, message: "The file has no table with a header row" });

    for (const table of parsed) {
      const where = table.sourceName ? `${f.fileName} (${table.sourceName})` : f.fileName;
      const chosen = options.entities?.[f.id];
      if (chosen !== undefined && !isImportEntity(chosen)) {
        problems.push({ fileName: where, message: `"${chosen}" is not something that can be imported` });
        continue;
      }
      const entity = inferEntity(f.fileName, table.sourceName, chosen as ImportEntity | undefined);
      if (!entity) {
        problems.push({ fileName: where, message: "Cannot tell what this table holds. Name the file or sheet after what it holds (for example customers.csv) or choose it when staging" });
        continue;
      }
      if (!tierAllows(batch.tier, entity)) {
        problems.push({ fileName: where, message: `This batch is tier A (opening balances and the last reading only), which does not include ${entity.replace("_", " ")}. History (readings, invoices, payments, adjustments) needs a tier B or C batch: create one with that tier, or leave this file out` });
        continue;
      }
      const usable = await ctx.withTenant((tx) => usableLoader(tx, entity, licensed));
      if ("problem" in usable) {
        problems.push({ fileName: where, message: usable.problem });
        continue;
      }
      if (table.rows.length === 0) {
        problems.push({ fileName: where, message: "The table has a header but no rows" });
        continue;
      }
      if (table.rows.length > MAX_ROWS_PER_TABLE) {
        problems.push({ fileName: where, message: `The table has more than ${MAX_ROWS_PER_TABLE} rows; split it into parts` });
        continue;
      }
      const added = await ctx.withTenant(async (tx) => {
        const [existing] = await tx.select({ id: importFile.id }).from(importFile).where(and(eq(importFile.batchId, batchId), eq(importFile.fileId, f.id), eq(importFile.sourceName, table.sourceName)));
        if (existing) return 0;
        // The batch row is the lock that serialises numbering.
        await batchRow(tx, batchId, true);
        const [numbering] = await tx.execute<{ part: number; base: number }>(sql`
          select coalesce((select max(part) from migration.import_file where batch_id = ${batchId} and entity = ${entity}), 0) + 1 as part,
                 coalesce((select max(row_number) from migration.staged_row where batch_id = ${batchId} and entity = ${entity}), 0) as base`);
        const { part, base } = numbering!;
        const [inserted] = await tx
          .insert(importFile)
          .values({ organizationId: ctx.organizationId, batchId, fileId: f.id, fileName: f.fileName, sourceName: table.sourceName, entity, part, headers: table.headers, rowCount: table.rows.length })
          .returning({ id: importFile.id });
        let n = base;
        for (const group of chunks(table.rows, ROWS_PER_INSERT)) {
          await tx.insert(stagedRow).values(
            group.map((r) => ({
              organizationId: ctx.organizationId,
              batchId,
              importFileId: inserted!.id,
              entity,
              rowNumber: ++n,
              sourceRow: r.sourceRow,
              raw: Object.fromEntries(table.headers.flatMap((h, i) => (h === "" ? [] : [[h, r.cells[i] ?? ""] as const]))),
            })),
          );
        }
        return table.rows.length;
      });
      tables += 1;
      rows += added;
    }
  }

  const fileErrors = problems.map((p) => (p.fileName ? `${p.fileName}: ${p.message}` : p.message));
  const staged = await ctx.withTenant(async (tx) => {
    const row = await batchRow(tx, batchId, true);
    if (row.status !== "uploading") return false;
    const [existing] = await tx.select({ n: sql<number>`count(*)::int` }).from(stagedRow).where(eq(stagedRow.batchId, batchId));
    if (problems.length) {
      await tx.insert(importError).values(problems.map((p) => ({ organizationId: ctx.organizationId, batchId, message: p.fileName ? `${p.fileName}: ${p.message}` : p.message, run: 1, stage: "file" as const })));
    }
    if (!existing || existing.n === 0) return false;
    const headers = await tx.execute<{ entity: ImportEntity; headers: string[] }>(sql`
      select distinct on (entity) entity, headers from migration.import_file where batch_id = ${batchId} order by entity, part`);
    const mappings: Record<string, Record<string, string>> = {};
    for (const h of headers) {
      const loader = (await usableLoader(tx, h.entity, licensed)) as { loader?: Parameters<typeof autoMapping>[0] };
      if (loader.loader) mappings[h.entity] = autoMapping(loader.loader, h.headers);
    }
    await moveBatch(tx, row, "staged", { mappings, validationRun: 1 });
    return true;
  });
  if (!staged) {
    await failBatch(ctx, batchId, fileErrors.length ? fileErrors.join("; ") : "Nothing was staged", "Data import could not be staged");
    // The file errors were written with the failure: nothing else to do.
  }
  return { skipped: false, tables, rows, fileErrors };
}
