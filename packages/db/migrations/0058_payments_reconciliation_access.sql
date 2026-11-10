-- Custom: daily reconciliation (P-08) is history. The app role (default privileges from 0050 already
-- grant the table rights) may only insert and select runs, items and resolutions.
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."reconciliation_run" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."reconciliation_item" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."reconciliation_resolution" FROM "flowless_app";--> statement-breakpoint

-- The scheduler's cross-tenant finder: organizations licensed for payments (the daily job is then
-- queued inside each organization's own transaction). Reads only the licence table.
CREATE FUNCTION "payments"."reconciliation_organizations"(after_id uuid, batch integer)
RETURNS TABLE(organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT m.organization_id FROM kernel.organization_module AS m
   WHERE m.module = 'payments'
     AND (after_id IS NULL OR m.organization_id > after_id)
   ORDER BY m.organization_id
   LIMIT batch
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION "payments"."reconciliation_organizations"(uuid, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "payments"."reconciliation_organizations"(uuid, integer) TO "flowless_app";
