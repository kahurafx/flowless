import type { Transaction } from "@flowless/db";
import { importBatch, importError, importFile, stagedRow } from "@flowless/db/schema/migration";
import { IMPORT_ENTITIES, IMPORT_TIERS, importEntityOrder, isImportEntity } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { UserActionEnv } from "../../kernel/action-env";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { defineFileSubject } from "../../kernel/file-subjects";
import { importLoaders } from "../../kernel/import-loader-registry";
import { enqueueJob } from "../../kernel/jobs";
import { BATCH_SUBJECT } from "./stage";
import { stageJob, validateJob } from "./jobs";
import { csvLine, entityLabel, safeCell, templateColumns, templateCsv } from "./templates";
import { batchRow, moveBatch } from "./store";

const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The kernel file service holds the uploads of a batch: the subject id is the batch id, so a big table goes up as several files. */
export const importFileSubject = defineFileSubject({
  kind: BATCH_SUBJECT,
  module: "migration",
  label: "Legacy data file",
  limits: { photos: 0, documents: 200, maxBytes: 50 * 1024 * 1024 },
  async authorize(ctx, subjectId, mode) {
    const notFound = () => new TRPCError({ code: "NOT_FOUND", message: "Import batch not found" });
    if (!uuidLike.test(subjectId)) throw notFound();
    if (!ctx.permissions.has(mode === "read" ? "migration:read" : "migration:run")) throw notFound();
    if ((await ctx.scope()).kind !== "all") throw notFound();
    const [batch] = await ctx.tx.select({ status: importBatch.status }).from(importBatch).where(eq(importBatch.id, subjectId));
    if (!batch) throw notFound();
    if (mode !== "read" && batch.status !== "uploading") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Files can only be added while the batch is uploading" });
    return { manage: ctx.permissions.has("migration:run") };
  },
});

export const createInput = z.object({ id: z.uuid(), name: z.string().trim().min(1).max(200), tier: z.enum(IMPORT_TIERS) });

/** Creates the batch (the client mints the id, which is also the id uploads attach to). The same id again returns it. */
export async function createBatch(env: UserActionEnv, input: z.infer<typeof createInput>) {
  const [existing] = await env.tx.select().from(importBatch).where(eq(importBatch.id, input.id));
  if (existing) return { id: existing.id, status: existing.status, replayed: true };
  const [created] = await env.tx
    .insert(importBatch)
    .values({ id: input.id, organizationId: env.organizationId, name: input.name, tier: input.tier, createdByUserId: env.actor.userId })
    .onConflictDoNothing()
    .returning();
  if (!created) throw new TRPCError({ code: "CONFLICT", message: "That id is already in use" });
  await env.audit({ action: "migration.batch_created", subjectType: "import_batch", subjectId: created.id, after: { name: created.name, tier: created.tier } });
  return { id: created.id, status: created.status, replayed: false };
}

export const listInput = z.object({ limit: z.number().int().min(1).max(200).default(50) });

export async function listBatches(tx: Transaction, input: z.infer<typeof listInput>) {
  const rows = await tx.select().from(importBatch).orderBy(desc(importBatch.createdAt), desc(importBatch.id)).limit(input.limit);
  return rows.map((b) => ({ id: b.id, name: b.name, tier: b.tier, status: b.status, failureReason: b.failureReason, createdAt: b.createdAt, updatedAt: b.updatedAt, committedAt: b.committedAt, rolledBackAt: b.rolledBackAt }));
}

export const stageInput = z.object({ batchId: z.uuid(), /** File id to entity, for files that cannot be told by name. */ entities: z.record(z.uuid(), z.string()).optional() });

/** Queues staging (the files are read in the worker). */
export async function requestStage(env: UserActionEnv, input: z.infer<typeof stageInput>) {
  const batch = await batchRow(env.tx, input.batchId, true);
  if (batch.status !== "uploading") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Only a batch that is still uploading can be staged" });
  const key = `migration.stage:${batch.id}`;
  await enqueueJob(env.tx, env.organizationId, stageJob, { batchId: batch.id, ...(input.entities ? { entities: input.entities } : {}) }, { createdByUserId: env.actor.userId, idempotencyKey: key });
  await env.audit({ action: "migration.stage_requested", subjectType: "import_batch", subjectId: batch.id });
  return { queued: true };
}

export async function requestValidate(env: UserActionEnv, batchId: string) {
  const batch = await batchRow(env.tx, batchId, true);
  if (batch.status !== "staged") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Stage the batch before validating it" });
  await enqueueJob(env.tx, env.organizationId, validateJob, { batchId }, { createdByUserId: env.actor.userId, idempotencyKey: `migration.validate:${batchId}:${batch.validationRun}` });
  await env.audit({ action: "migration.validate_requested", subjectType: "import_batch", subjectId: batchId });
  return { queued: true };
}

export const mappingInput = z.object({ batchId: z.uuid(), entity: z.string(), /** Template column to the file's header. */ mapping: z.record(z.string(), z.string()) });

/** Q-01: sets the column mapping of one entity. Everything is validated again afterwards, so the batch goes back to `staged`. */
export async function setMapping(env: UserActionEnv, input: z.infer<typeof mappingInput>) {
  const { tx } = env;
  const batch = await batchRow(tx, input.batchId, true);
  if (!isImportEntity(input.entity)) throw new TRPCError({ code: "BAD_REQUEST", message: "Unknown entity" });
  if (batch.status !== "staged" && batch.status !== "validated" && batch.status !== "dry_run_ready") {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The mapping can be changed after staging and before the commit" });
  }
  const loader = importLoaders.find((l) => l.entity === input.entity);
  const files = await tx.select({ headers: importFile.headers }).from(importFile).where(and(eq(importFile.batchId, batch.id), eq(importFile.entity, input.entity)));
  if (!loader || !files.length) throw new TRPCError({ code: "NOT_FOUND", message: "That entity is not in this batch" });
  if (!(loader.module === "kernel" || (await loadEntitlements(tx)).includes(loader.module))) throw new TRPCError({ code: "NOT_FOUND", message: "That entity is not in this batch" });
  const headers = new Set(files.flatMap((f) => f.headers));
  const columns = new Set(templateColumns(loader).map((c) => c.key));
  for (const [column, header] of Object.entries(input.mapping)) {
    if (!columns.has(column)) throw new TRPCError({ code: "BAD_REQUEST", message: `${column} is not a column of the ${entityLabel(input.entity)} template` });
    if (!headers.has(header)) throw new TRPCError({ code: "BAD_REQUEST", message: `The files have no column "${header}"` });
  }
  const before = batch.mappings[input.entity] ?? {};
  const unchanged = JSON.stringify(Object.entries(before).sort()) === JSON.stringify(Object.entries(input.mapping).sort());
  if (unchanged) return { changed: false, status: batch.status };
  const run = batch.validationRun + 1;
  const mappings = { ...batch.mappings, [input.entity]: input.mapping };
  if (batch.status !== "staged") await moveBatch(tx, batch, "staged", { mappings, validationRun: run });
  else await tx.update(importBatch).set({ mappings, validationRun: run, updatedAt: new Date() }).where(eq(importBatch.id, batch.id));
  // Every row is read again under the new mapping: the old verdicts and errors belong to the earlier run.
  await tx.update(stagedRow).set({ status: "staged", mapped: null, legacyId: null }).where(and(eq(stagedRow.batchId, batch.id), inArray(stagedRow.status, ["valid", "invalid"])));
  await env.audit({ action: "migration.mapping_changed", subjectType: "import_batch", subjectId: batch.id, before: { entity: input.entity, mapping: before }, after: { entity: input.entity, mapping: input.mapping } });
  return { changed: true, status: "staged" as const };
}

/** Q-01: the entities the organization can import (a loader is registered and its module licensed), with their template columns. */
export async function listTemplates(tx: Transaction) {
  const licensed = await loadEntitlements(tx);
  return importLoaders
    .filter((l) => l.module === "kernel" || licensed.includes(l.module))
    .sort((a, b) => importEntityOrder(a.entity) - importEntityOrder(b.entity))
    .map((l) => ({ entity: l.entity, label: entityLabel(l.entity), tier: IMPORT_ENTITIES[importEntityOrder(l.entity)]!.tier, columns: templateColumns(l).map((c) => ({ key: c.key, label: c.label, required: c.required, description: c.description ?? null, example: c.example ?? null })) }));
}

export async function downloadTemplate(tx: Transaction, entity: string) {
  const licensed = await loadEntitlements(tx);
  const loader = importLoaders.find((l) => l.entity === entity);
  if (!loader || !(loader.module === "kernel" || licensed.includes(loader.module))) throw new TRPCError({ code: "NOT_FOUND", message: "No template for that" });
  return { fileName: `${loader.entity}-template.csv`, csv: templateCsv(loader) };
}

export const errorReportInput = z.object({ batchId: z.uuid() });

/** The error report as a CSV: file problems, then validation and commit errors of the current run, by entity and row. */
export async function errorReport(tx: Transaction, batchId: string) {
  const batch = await batchRow(tx, batchId);
  const rows = await tx
    .select()
    .from(importError)
    .where(and(eq(importError.batchId, batchId), sql`(${importError.stage} = 'file' or ${importError.run} = ${batch.validationRun})`))
    .orderBy(asc(importError.stage), asc(importError.entity), asc(importError.rowNumber), asc(importError.createdAt));
  const header = ["entity", "row", "legacy_id", "column", "problem", "stage"];
  const lines = rows.map((r) => csvLine([r.entity ?? "", r.sourceRow?.toString() ?? "", r.legacyId ?? "", r.column ?? "", r.message, r.stage].map(safeCell)));
  return { fileName: `import-errors-${batchId.slice(0, 8)}.csv`, count: rows.length, csv: `\uFEFF${csvLine(header)}\r\n${lines.map((l) => `${l}\r\n`).join("")}` };
}

export const errorListInput = z.object({ batchId: z.uuid(), limit: z.number().int().min(1).max(500).default(100), offset: z.number().int().min(0).default(0) });

export async function listErrors(tx: Transaction, input: z.infer<typeof errorListInput>) {
  const batch = await batchRow(tx, input.batchId);
  return tx
    .select({ entity: importError.entity, rowNumber: importError.rowNumber, sourceRow: importError.sourceRow, legacyId: importError.legacyId, column: importError.column, message: importError.message, stage: importError.stage })
    .from(importError)
    .where(and(eq(importError.batchId, input.batchId), sql`(${importError.stage} = 'file' or ${importError.run} = ${batch.validationRun})`))
    .orderBy(asc(importError.stage), asc(importError.entity), asc(importError.rowNumber))
    .limit(input.limit)
    .offset(input.offset);
}
