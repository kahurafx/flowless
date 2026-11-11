import { sql } from "drizzle-orm";
import { type AnyPgColumn, bigint, check, foreignKey, index, integer, jsonb, numeric, pgSchema, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { IMPORT_BATCH_STATUSES, IMPORT_ENTITY_KEYS, IMPORT_TIERS, STAGED_ROW_STATUSES } from "@flowless/shared-types";
import { tenantPolicy } from "../tenant";
import { organization } from "./auth";

/**
 * The Migration module's import pipeline (Q-01 to Q-08).
 *
 * - `import_batch` is one migration run for one organization. Its `status` moves only along
 *   `IMPORT_BATCH_MOVES` (a trigger enforces it). The app role may UPDATE only the working columns
 *   (status, mappings, validation_run, failure_reason, the stamps); that is the one justified update
 *   path, since a batch is a process that moves. No DELETE. Counts are never stored: they are
 *   computed from `staged_row` on each read.
 * - `import_file` (one per sheet, CSV or zip member read), `import_error` and `legacy_map` are
 *   append-only history. `legacy_map` may only have `rolled_back_at` set (a rollback frees the legacy id
 *   for a new import and keeps the record of what was created).
 * - `staged_row` keeps the raw cells forever (insert-only columns); validation and commit update only
 *   `mapped`, `legacy_id`, `status` and `flowless_id`. Rows are never deleted.
 */
export const migration = pgSchema("migration");

const organizationId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organization.id);

const oneOf = (column: AnyPgColumn, values: readonly string[]) => sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;
const stamp = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const importBatch = migration.table(
  "import_batch",
  {
    /** Minted by the client: it is also the id of the batch's file subject, so uploads can start before the batch exists. */
    id: uuid("id").primaryKey(),
    organizationId: organizationId(),
    name: text("name").notNull(),
    tier: text("tier", { enum: IMPORT_TIERS }).notNull(),
    status: text("status", { enum: IMPORT_BATCH_STATUSES }).notNull().default("uploading"),
    /** Column mapping per entity: { entity: { templateColumn: sourceHeader } }. */
    mappings: jsonb("mappings").$type<Record<string, Record<string, string>>>().notNull().default({}),
    /** Which validation pass the current `import_error` rows belong to. */
    validationRun: integer("validation_run").notNull().default(0),
    failureReason: text("failure_reason"),
    createdByUserId: uuid("created_by_user_id").notNull(),
    createdAt: stamp(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    committedAt: timestamp("committed_at", { withTimezone: true }),
    rolledBackAt: timestamp("rolled_back_at", { withTimezone: true }),
  },
  (t) => [
    unique("import_batch_organization_id_id_unique").on(t.organizationId, t.id),
    check("import_batch_status_valid", oneOf(t.status, IMPORT_BATCH_STATUSES)),
    check("import_batch_tier_valid", oneOf(t.tier, IMPORT_TIERS)),
    check("import_batch_name_present", sql`length(btrim(${t.name})) > 0`),
    index("import_batch_status_idx").on(t.organizationId, t.status),
    tenantPolicy(t.organizationId),
  ],
);

/** One source read into staging: a CSV file, a sheet of a workbook or a member of a zip. Insert-only. */
export const importFile = migration.table(
  "import_file",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    batchId: uuid("batch_id").notNull(),
    /** The kernel file (opaque). */
    fileId: uuid("file_id").notNull(),
    fileName: text("file_name").notNull(),
    /** The sheet or zip member, empty for a plain CSV. */
    sourceName: text("source_name").notNull().default(""),
    entity: text("entity", { enum: IMPORT_ENTITY_KEYS }).notNull(),
    /** Order the part was read in: parts of one entity are read in `part` order and their rows numbered on. */
    part: integer("part").notNull(),
    headers: jsonb("headers").$type<string[]>().notNull(),
    rowCount: integer("row_count").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    unique("import_file_organization_id_id_unique").on(t.organizationId, t.id),
    unique("import_file_source_unique").on(t.batchId, t.fileId, t.sourceName),
    foreignKey({ columns: [t.organizationId, t.batchId], foreignColumns: [importBatch.organizationId, importBatch.id], name: "import_file_batch_fk" }),
    check("import_file_entity_valid", oneOf(t.entity, IMPORT_ENTITY_KEYS)),
    tenantPolicy(t.organizationId),
  ],
);

export const stagedRow = migration.table(
  "staged_row",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    batchId: uuid("batch_id").notNull(),
    importFileId: uuid("import_file_id").notNull(),
    entity: text("entity", { enum: IMPORT_ENTITY_KEYS }).notNull(),
    /** 1-based, continuous for the entity across the batch's parts. */
    rowNumber: integer("row_number").notNull(),
    /** 1-based line (CSV) or row (sheet) in the source, for the error report. */
    sourceRow: integer("source_row").notNull(),
    legacyId: text("legacy_id"),
    /** The cells as read: { sourceHeader: text }. Never changes. */
    raw: jsonb("raw").$type<Record<string, string>>().notNull(),
    /** What the loader's `validate` returned. */
    mapped: jsonb("mapped").$type<Record<string, unknown>>(),
    status: text("status", { enum: STAGED_ROW_STATUSES }).notNull().default("staged"),
    /** What the commit created or found (opaque id in the target module). */
    flowlessId: text("flowless_id"),
  },
  (t) => [
    unique("staged_row_organization_id_id_unique").on(t.organizationId, t.id),
    unique("staged_row_number_unique").on(t.batchId, t.entity, t.rowNumber),
    foreignKey({ columns: [t.organizationId, t.batchId], foreignColumns: [importBatch.organizationId, importBatch.id], name: "staged_row_batch_fk" }),
    foreignKey({ columns: [t.organizationId, t.importFileId], foreignColumns: [importFile.organizationId, importFile.id], name: "staged_row_file_fk" }),
    check("staged_row_status_valid", oneOf(t.status, STAGED_ROW_STATUSES)),
    index("staged_row_work_idx").on(t.batchId, t.entity, t.status, t.rowNumber),
    index("staged_row_legacy_idx").on(t.batchId, t.entity, t.legacyId),
    tenantPolicy(t.organizationId),
  ],
);

/** What was wrong, per row and column, for one validation pass (or a commit that a loader refused). Insert-only. */
export const importError = migration.table(
  "import_error",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    batchId: uuid("batch_id").notNull(),
    entity: text("entity", { enum: IMPORT_ENTITY_KEYS }),
    stagedRowId: uuid("staged_row_id"),
    rowNumber: integer("row_number"),
    sourceRow: integer("source_row"),
    legacyId: text("legacy_id"),
    column: text("column"),
    message: text("message").notNull(),
    /** `validation_run` of the batch when it was written; only the current run counts. */
    run: integer("run").notNull(),
    stage: text("stage", { enum: ["file", "validate", "commit"] }).notNull(),
    createdAt: stamp(),
  },
  (t) => [
    foreignKey({ columns: [t.organizationId, t.batchId], foreignColumns: [importBatch.organizationId, importBatch.id], name: "import_error_batch_fk" }),
    check("import_error_stage_valid", sql`${t.stage} in ('file', 'validate', 'commit')`),
    index("import_error_batch_idx").on(t.batchId, t.run),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * Q-07: legacy id -> Flowless id, per organization and entity. The unique index over live rows is what makes an
 * import idempotent: a second import of the same legacy id finds the row and creates nothing.
 */
export const legacyMap = migration.table(
  "legacy_map",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    entity: text("entity", { enum: IMPORT_ENTITY_KEYS }).notNull(),
    legacyId: text("legacy_id").notNull(),
    flowlessId: text("flowless_id").notNull(),
    batchId: uuid("batch_id").notNull(),
    createdAt: stamp(),
    rolledBackAt: timestamp("rolled_back_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({ columns: [t.organizationId, t.batchId], foreignColumns: [importBatch.organizationId, importBatch.id], name: "legacy_map_batch_fk" }),
    uniqueIndex("legacy_map_live_unique").on(t.organizationId, t.entity, t.legacyId).where(sql`${t.rolledBackAt} is null`),
    index("legacy_map_batch_idx").on(t.batchId, t.entity),
    check("legacy_map_legacy_id_present", sql`length(btrim(${t.legacyId})) > 0`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * Go-live sign-off of one account (Q-06, M5): recorded only once the account's ledger reconciles with the legacy
 * closing balance (or the difference was accepted as a legacy-variance line). Insert-only, one per account; the
 * figures at the time are kept so the sign-off can be read later without recomputing.
 */
export const accountSignoff = migration.table(
  "account_signoff",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    accountId: uuid("account_id").notNull(),
    batchId: uuid("batch_id"),
    /** `reconciled`, or `variance_accepted` when an accepted legacy-variance line closed the difference. */
    status: text("status").notNull(),
    computedClosing: bigint("computed_closing", { mode: "bigint" }).notNull(),
    legacyClosing: bigint("legacy_closing", { mode: "bigint" }).notNull(),
    signedOffByUserId: uuid("signed_off_by_user_id").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    uniqueIndex("account_signoff_account_unique").on(t.organizationId, t.accountId),
    check("account_signoff_status_valid", sql`${t.status} in ('reconciled', 'variance_accepted')`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * Parallel-run comparison (Q-10, M6): what the legacy system, still running alongside, says about one account for
 * one period. Comparison-only: nothing here is billing data and nothing in billing reads it; the report joins it
 * with Billing's, Metering's and Accounts' published reads. Insert-only, except that a rollback of the batch stamps
 * `rolled_back_at` (once), which frees the account and period for a corrected file.
 */
export const legacyComparison = migration.table(
  "legacy_comparison",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    batchId: uuid("batch_id").notNull(),
    /** The row's own legacy id (`legacy_id` of the file; the pipeline's idempotency key). */
    legacyId: text("legacy_id").notNull(),
    accountLegacyId: text("account_legacy_id").notNull(),
    /** Calendar month, `YYYY-MM`. */
    period: text("period").notNull(),
    /** Units the legacy system billed (up to 6 decimals), when it says. */
    legacyUnits: numeric("legacy_units", { precision: 20, scale: 6 }),
    /** Minor units. */
    legacyBilled: bigint("legacy_billed", { mode: "bigint" }),
    legacyClosing: bigint("legacy_closing", { mode: "bigint" }),
    legacyInvoiceCount: integer("legacy_invoice_count"),
    legacyPaymentCount: integer("legacy_payment_count"),
    legacyReadingCount: integer("legacy_reading_count"),
    createdAt: stamp(),
    rolledBackAt: timestamp("rolled_back_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({ columns: [t.organizationId, t.batchId], foreignColumns: [importBatch.organizationId, importBatch.id], name: "legacy_comparison_batch_fk" }),
    uniqueIndex("legacy_comparison_live_unique").on(t.organizationId, t.accountLegacyId, t.period).where(sql`${t.rolledBackAt} is null`),
    index("legacy_comparison_period_idx").on(t.organizationId, t.period),
    check("legacy_comparison_period_valid", sql`${t.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    check("legacy_comparison_counts", sql`coalesce(${t.legacyInvoiceCount}, 0) >= 0 and coalesce(${t.legacyPaymentCount}, 0) >= 0 and coalesce(${t.legacyReadingCount}, 0) >= 0 and coalesce(${t.legacyUnits}, 0) >= 0`),
    tenantPolicy(t.organizationId),
  ],
);
