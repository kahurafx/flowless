import type { Transaction } from "@flowless/db";
import type { ImportEntity, ModuleKey } from "@flowless/shared-types";
import type { UserActionEnv } from "./action-env";

/**
 * Entity loaders for the Migration module's import pipeline (Q-01 to Q-08). The pipeline is generic: it
 * stages, maps, validates, commits in chunks and rolls back; what an entity *is* belongs to the module that
 * owns it. That module registers a loader from its `registerKernel` (`kernel.importLoader(...)`), so the
 * Migration module never reads another module's tables and an unlicensed module's entities are simply not
 * offered (NF-30, NF-31). Registering the same entity twice throws. Live: read it only after wiring.
 */

/** One column of an entity's template. `legacy_id` is implicit, always first and always required. */
export interface ImportColumn {
  /** snake_case; the header of the downloadable template and the key `validate` receives. */
  key: string;
  label: string;
  required: boolean;
  description?: string;
  example?: string;
}

export interface ImportRowIssue {
  /** The template column at fault; omit for the row as a whole. */
  column?: string;
  message: string;
}

export type ValidateResult = { ok: true; mapped: Record<string, unknown> } | { ok: false; errors: readonly ImportRowIssue[] };

export interface ImportContext {
  tx: Transaction;
  organizationId: string;
  batchId: string;
}

export interface ValidateContext extends ImportContext {
  /** Is there a record for this legacy id, already imported or staged and not invalid in this batch? (For references to other entities.) */
  exists(entity: ImportEntity, legacyId: string): Promise<boolean>;
  /** The validated values of a row of this batch (what that entity's `validate` returned), or null when it is not in the batch or not valid. */
  staged(entity: ImportEntity, legacyId: string): Promise<Record<string, unknown> | null>;
  /** The Flowless id an earlier import made for a legacy id, or null. */
  resolve(entity: ImportEntity, legacyId: string): Promise<string | null>;
}

export interface CommitContext extends ImportContext {
  /** Rows written by an import carry this as their source where the target supports it (Q-05). */
  source: "migration";
  /** The person who ran the import. */
  actorUserId: string;
  /** Audit (source `import`) and events for the owning module's use cases, in the same transaction. */
  env: UserActionEnv;
  /** The Flowless id an earlier (or this) import made for a legacy id, or null. */
  resolve(entity: ImportEntity, legacyId: string): Promise<string | null>;
}

export interface CommitRow {
  rowNumber: number;
  legacyId: string;
  /** What `validate` returned. */
  mapped: Record<string, unknown>;
}

/** Per input row, in order: the Flowless id it became, or why it could not be created. */
export type CommitResult = { legacyId: string; flowlessId: string } | { legacyId: string; error: string };

export interface RollbackItem {
  legacyId: string;
  flowlessId: string;
}

/** `blocked` rows are why the whole rollback is refused (later data depends on them). Nothing is kept of a refused rollback. */
export interface RollbackResult {
  blocked: readonly { legacyId: string; reason: string }[];
}

/** One staged row as a group check sees it. */
export interface GroupRow {
  rowNumber: number;
  legacyId: string;
  /** What `validate` returned. */
  mapped: Record<string, unknown>;
}

export interface GroupIssue {
  legacyId: string;
  column?: string;
  message: string;
}

/**
 * Rows that belong together (the lines of one invoice, the rows of one account): `key` is a template column; the
 * validated `mapped` values must repeat it under the same name. The pipeline never splits a group across commit
 * chunks, marks every row of a group invalid when one of them is, and runs `check` once per group whose rows are all
 * valid, after the entity's rows have been validated one by one (sums, repeated header fields, duplicates).
 */
export interface LoaderGroup {
  key: string;
  check?(rows: readonly GroupRow[], ctx: ValidateContext): Promise<readonly GroupIssue[]> | readonly GroupIssue[];
}

export interface EntityLoader {
  readonly entity: ImportEntity;
  /** Optional grouping of rows that are validated and committed together. */
  readonly group?: LoaderGroup;
  /** The loader is offered while this module is licensed. */
  readonly module: ModuleKey | "kernel";
  readonly columns: readonly ImportColumn[];
  /** Checks one row (already mapped to template columns, trimmed strings). Runs inside the tenant transaction, so it may look things up. */
  validate(row: Readonly<Record<string, string>>, ctx: ValidateContext): Promise<ValidateResult> | ValidateResult;
  /**
   * Creates the rows in the caller's transaction (the whole chunk commits or none of it). Must use `source = migration`
   * and original dates, run no billing and send no notifications (Q-05). Rows whose legacy id was already imported never arrive.
   */
  commit(tx: Transaction, rows: readonly CommitRow[], ctx: CommitContext): Promise<readonly CommitResult[]>;
  /** Removes what `commit` created, or reports why it cannot. Runs in the rollback's single transaction. */
  rollback(tx: Transaction, items: readonly RollbackItem[], ctx: CommitContext): Promise<RollbackResult>;
}

export function defineImportLoader(loader: EntityLoader): EntityLoader {
  return loader;
}

export const importLoaders: readonly EntityLoader[] = [];
const list = importLoaders as EntityLoader[];

export function registerImportLoader(loader: EntityLoader): void {
  if (list.some((l) => l.entity === loader.entity)) throw new Error(`Import loader for "${loader.entity}" is registered twice`);
  list.push(loader);
}

/** For tests: removes a loader. */
export function unregisterImportLoader(entity: ImportEntity): void {
  const i = list.findIndex((l) => l.entity === entity);
  if (i >= 0) list.splice(i, 1);
}

export const loaderFor = (entity: string): EntityLoader | undefined => list.find((l) => l.entity === entity);
