-- Custom: grants and guarantees for the `nrw` schema (R-01), copied from the kernel block of 0001_schema_access.sql.
-- Only flowless_app reaches it.

GRANT USAGE ON SCHEMA "nrw" TO "flowless_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "nrw" TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "nrw" GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "nrw" GRANT USAGE, SELECT ON SEQUENCES TO "flowless_app";--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "nrw" TO "flowless_app";--> statement-breakpoint

-- A water balance snapshot is append-only: a different result is a later run, never an edit.
REVOKE UPDATE, DELETE, TRUNCATE ON "nrw"."balance_run" FROM "flowless_app";--> statement-breakpoint

-- The worker's cross-tenant finder for the scheduled balances: organizations licensed for NRW, in id order after
-- `after_id`. Only organization ids come back; each is then read inside withTenant.
CREATE FUNCTION "nrw"."balance_organizations"(after_id uuid, batch integer)
RETURNS TABLE(organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT m.organization_id FROM kernel.organization_module AS m
   WHERE m.module = 'nrw'
     AND (after_id IS NULL OR m.organization_id > after_id)
   ORDER BY m.organization_id
   LIMIT batch
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "nrw"."balance_organizations"(uuid, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "nrw"."balance_organizations"(uuid, integer) TO "flowless_app";
