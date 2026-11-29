-- M-12: the worker's cross-tenant finder for the bulk meter reading jobs: organizations licensed for Metering that have
-- ever saved bulk meter schedules (so switching them off still resolves what is open), in id order after `after_id`.
-- Only organization ids come back; each is then read inside withTenant.
CREATE FUNCTION "metering"."bulk_task_organizations"(after_id uuid, batch integer)
RETURNS TABLE(organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT m.organization_id FROM kernel.organization_module AS m
   WHERE m.module = 'metering'
     AND (after_id IS NULL OR m.organization_id > after_id)
     AND EXISTS (SELECT 1 FROM kernel.config_version AS c WHERE c.organization_id = m.organization_id AND c.key = 'metering.bulk_schedules')
   ORDER BY m.organization_id
   LIMIT batch
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "metering"."bulk_task_organizations"(uuid, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "metering"."bulk_task_organizations"(uuid, integer) TO "flowless_app";
