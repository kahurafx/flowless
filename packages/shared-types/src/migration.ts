/*
 * Data migration vocabulary shared by the API, the database checks and the screens (Q-01 to Q-10).
 * A batch's state moves along `IMPORT_BATCH_MOVES` only, and the database refuses any other move
 * (`migration.is_valid_batch_move`); a test keeps the two in step.
 */

/** Q-04: A = opening balances and the last reading; B = 12 to 24 months of history; C = full history. */
export const IMPORT_TIERS = ["A", "B", "C"] as const;
export type ImportTier = (typeof IMPORT_TIERS)[number];

export const IMPORT_BATCH_STATUSES = ["uploading", "staged", "validated", "dry_run_ready", "committing", "committed", "failed", "rolled_back"] as const;
export type ImportBatchStatus = (typeof IMPORT_BATCH_STATUSES)[number];

/**
 * Q-02: a batch is uploaded, staged, validated, shown as a dry run, committed in chunks and can be rolled back.
 * Changing the column mapping sends it back to `staged` (everything is validated again). A failed commit can
 * be resumed (`failed` to `committing`) or rolled back.
 */
export const IMPORT_BATCH_MOVES: Readonly<Record<ImportBatchStatus, readonly ImportBatchStatus[]>> = {
  uploading: ["staged", "failed"],
  staged: ["validated", "failed"],
  validated: ["dry_run_ready", "staged", "failed"],
  dry_run_ready: ["committing", "validated", "staged"],
  committing: ["committed", "failed"],
  committed: ["rolled_back"],
  failed: ["committing", "staged", "rolled_back"],
  rolled_back: [],
};

export const canMoveImportBatch = (from: ImportBatchStatus, to: ImportBatchStatus): boolean => IMPORT_BATCH_MOVES[from].includes(to);

/** A staged row: `staged` (read), then `valid` or `invalid` (validation), then `committed`, `skipped` (already imported) or `failed`; `rolled_back` once its batch was rolled back. */
export const STAGED_ROW_STATUSES = ["staged", "valid", "invalid", "committed", "skipped", "failed", "rolled_back"] as const;
export type StagedRowStatus = (typeof STAGED_ROW_STATUSES)[number];

/**
 * Q-03: the entities an import carries, in the order they commit (and the reverse order they roll back).
 * `tier` is the lowest tier that may include the entity: history is for B and C.
 */
export const IMPORT_ENTITIES = [
  { key: "hierarchy", label: "Areas and schemes", tier: "A" },
  { key: "categories", label: "Customer categories", tier: "A" },
  { key: "tariffs", label: "Tariffs", tier: "A" },
  { key: "charge_items", label: "Charge items", tier: "A" },
  { key: "customers", label: "Customers", tier: "A" },
  { key: "contacts", label: "Contacts", tier: "A" },
  { key: "accounts", label: "Accounts", tier: "A" },
  { key: "service_points", label: "Service points", tier: "A" },
  { key: "meters", label: "Meters", tier: "A" },
  { key: "last_readings", label: "Last valid reading", tier: "A" },
  { key: "opening_balances", label: "Opening balances", tier: "A" },
  { key: "reading_history", label: "Reading history", tier: "B" },
  { key: "invoice_history", label: "Invoice history", tier: "B" },
  { key: "payment_history", label: "Payment history", tier: "B" },
  { key: "adjustment_history", label: "Adjustment history", tier: "B" },
  // Q-10: comparison-only. Stored in Migration's own table for the parallel-run report; writes nothing to billing data.
  { key: "parallel_run_legacy", label: "Parallel-run comparison (legacy figures)", tier: "A" },
] as const satisfies readonly { key: string; label: string; tier: ImportTier }[];

export type ImportEntity = (typeof IMPORT_ENTITIES)[number]["key"];
export const IMPORT_ENTITY_KEYS = IMPORT_ENTITIES.map((e) => e.key) as unknown as readonly [ImportEntity, ...ImportEntity[]];

const ORDER = new Map<string, number>(IMPORT_ENTITIES.map((e, i) => [e.key, i]));
/** Position in the commit order. */
export const importEntityOrder = (entity: ImportEntity): number => ORDER.get(entity)!;
export const isImportEntity = (value: string): value is ImportEntity => ORDER.has(value);

/** Does the tier allow the entity (A: no history; B and C: all)? */
export const tierAllows = (tier: ImportTier, entity: ImportEntity): boolean => IMPORT_ENTITIES[importEntityOrder(entity)]!.tier === "A" || tier !== "A";

/** The `source` rows written by an import carry where the target supports it (Q-05). */
export const IMPORT_SOURCE = "migration";

/** The column every template starts with: the id of the record in the legacy system (Q-07). */
export const LEGACY_ID_COLUMN = "legacy_id";
