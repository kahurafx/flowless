-- Custom: the nightly meter consistency check's cross-tenant finder (I-03). Every organization licensed for
-- Inventory, in id order after `after_id`: the check also has to resolve its exceptions when the setting is turned
-- off, so it visits all of them. Only organization ids come back; the sweep reads each inside withTenant.
CREATE FUNCTION "inventory"."consistency_organizations"(after_id uuid, batch integer)
RETURNS TABLE(organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT m.organization_id FROM kernel.organization_module AS m
   WHERE m.module = 'inventory'
     AND (after_id IS NULL OR m.organization_id > after_id)
   ORDER BY m.organization_id
   LIMIT batch
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "inventory"."consistency_organizations"(uuid, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "inventory"."consistency_organizations"(uuid, integer) TO "flowless_app";
