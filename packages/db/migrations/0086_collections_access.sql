-- Custom: grants and guarantees for the `collections` schema (D-01, D-02), copied from the kernel block of
-- 0001_schema_access.sql. Only flowless_app reaches it.

GRANT USAGE ON SCHEMA "collections" TO "flowless_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "collections" TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "collections" GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "collections" GRANT USAGE, SELECT ON SEQUENCES TO "flowless_app";--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "collections" TO "flowless_app";--> statement-breakpoint

-- Logs and terms are append-only (NF-22): a mistake is a later event, never an edit.
REVOKE UPDATE, DELETE, TRUNCATE ON "collections"."collection_run" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "collections"."collection_task_event" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "collections"."commitment" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "collections"."commitment_installment" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "collections"."commitment_event" FROM "flowless_app";--> statement-breakpoint

-- A task is never deleted and only its working columns change.
REVOKE UPDATE, DELETE, TRUNCATE ON "collections"."collection_task" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("status", "assignee_user_id", "closed_at", "updated_at") ON "collections"."collection_task" TO "flowless_app";--> statement-breakpoint

-- The task is what its log says: the status and assignee change only to what the newest event of the task
-- describes, from the status it left; a closed task is final.
CREATE FUNCTION "collections"."guard_collection_task"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status OR NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id THEN
    IF OLD.status IN ('done', 'cancelled') THEN
      RAISE EXCEPTION 'A closed collection task cannot change' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM collections.collection_task_event AS e
       WHERE e.organization_id = NEW.organization_id
         AND e.task_id = NEW.id
         AND e.seq = (SELECT max(x.seq) FROM collections.collection_task_event AS x WHERE x.organization_id = NEW.organization_id AND x.task_id = NEW.id)
         AND e.from_status = OLD.status
         AND e.to_status = NEW.status
         AND e.assignee_user_id IS NOT DISTINCT FROM NEW.assignee_user_id
    ) THEN
      RAISE EXCEPTION 'A collection task changes only as its newest logged event describes' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "guard_collection_task" BEFORE UPDATE ON "collections"."collection_task"
FOR EACH ROW EXECUTE FUNCTION "collections"."guard_collection_task"();--> statement-breakpoint

-- The worker's cross-tenant finder for the daily evaluation: organizations licensed for Collections, in id
-- order after `after_id`. Only organization ids come back; the evaluation reads each inside withTenant.
CREATE FUNCTION "collections"."evaluation_organizations"(after_id uuid, batch integer)
RETURNS TABLE(organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT m.organization_id FROM kernel.organization_module AS m
   WHERE m.module = 'collections'
     AND (after_id IS NULL OR m.organization_id > after_id)
   ORDER BY m.organization_id
   LIMIT batch
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "collections"."evaluation_organizations"(uuid, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "collections"."evaluation_organizations"(uuid, integer) TO "flowless_app";
