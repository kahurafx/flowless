-- Custom: grants and guarantees for the `migration` schema (Q-02, Q-07, NF-22), copied from the
-- kernel block of 0001_schema_access.sql. Only flowless_app reaches it.

GRANT USAGE ON SCHEMA "migration" TO "flowless_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "migration" TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "migration" GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "migration" GRANT USAGE, SELECT ON SEQUENCES TO "flowless_app";--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "migration" TO "flowless_app";--> statement-breakpoint

-- Files read and errors found are history: insert and select only.
REVOKE UPDATE, DELETE, TRUNCATE ON "migration"."import_file" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "migration"."import_error" FROM "flowless_app";--> statement-breakpoint

-- A batch is a process that moves: only its working columns may change (never its tier, owner or name),
-- and its status only along the move table below. No DELETE.
REVOKE UPDATE, DELETE, TRUNCATE ON "migration"."import_batch" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("status", "mappings", "validation_run", "failure_reason", "updated_at", "committed_at", "rolled_back_at") ON "migration"."import_batch" TO "flowless_app";--> statement-breakpoint

-- Staged rows keep the cells as read. Validation and commit set only these columns. Never deleted.
REVOKE UPDATE, DELETE, TRUNCATE ON "migration"."staged_row" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("mapped", "legacy_id", "status", "flowless_id") ON "migration"."staged_row" TO "flowless_app";--> statement-breakpoint

-- The map of what an import created is history. A rollback only stamps `rolled_back_at` (once), which
-- frees the legacy id for a new import.
REVOKE UPDATE, DELETE, TRUNCATE ON "migration"."legacy_map" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("rolled_back_at") ON "migration"."legacy_map" TO "flowless_app";--> statement-breakpoint

CREATE FUNCTION "migration"."guard_legacy_map"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.rolled_back_at IS NOT NULL AND NEW.rolled_back_at IS DISTINCT FROM OLD.rolled_back_at THEN
    RAISE EXCEPTION 'a rolled back legacy mapping cannot change again' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE TRIGGER "guard_legacy_map" BEFORE UPDATE ON "migration"."legacy_map"
FOR EACH ROW EXECUTE FUNCTION "migration"."guard_legacy_map"();--> statement-breakpoint

-- Q-02: the batch move table, mirrored from IMPORT_BATCH_MOVES in shared-types (a test compares the two).
CREATE FUNCTION "migration"."is_valid_batch_move"(from_state text, to_state text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN from_state = 'uploading' THEN to_state IN ('staged', 'failed')
    WHEN from_state = 'staged' THEN to_state IN ('validated', 'failed')
    WHEN from_state = 'validated' THEN to_state IN ('dry_run_ready', 'staged', 'failed')
    WHEN from_state = 'dry_run_ready' THEN to_state IN ('committing', 'validated', 'staged')
    WHEN from_state = 'committing' THEN to_state IN ('committed', 'failed')
    WHEN from_state = 'committed' THEN to_state IN ('rolled_back')
    WHEN from_state = 'failed' THEN to_state IN ('committing', 'staged', 'rolled_back')
    ELSE false
  END
$$;--> statement-breakpoint

CREATE FUNCTION "migration"."guard_batch_status"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT "migration"."is_valid_batch_move"(OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'import batch cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE TRIGGER "guard_batch_status" BEFORE UPDATE ON "migration"."import_batch"
FOR EACH ROW EXECUTE FUNCTION "migration"."guard_batch_status"();
