-- Custom: grants and guarantees for the `inventory` schema (I-01), copied from the kernel block of
-- 0001_schema_access.sql. Only flowless_app reaches it.

GRANT USAGE ON SCHEMA "inventory" TO "flowless_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "inventory" TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "inventory" GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "inventory" GRANT USAGE, SELECT ON SEQUENCES TO "flowless_app";--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "inventory" TO "flowless_app";--> statement-breakpoint

-- The movement log, the serial register and the custody trail are append-only (NF-22): a mistake is a
-- reversal movement or a later event, never an edit.
REVOKE UPDATE, DELETE, TRUNCATE ON "inventory"."stock_movement" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "inventory"."serial_unit" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "inventory"."serial_event" FROM "flowless_app";--> statement-breakpoint

-- Items and locations are never deleted. Items change only the working columns (code, kind, tracking and
-- unit stay, so quantities keep their meaning); locations only name and active.
REVOKE UPDATE, DELETE, TRUNCATE ON "inventory"."item" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("name", "meter_model", "reorder_level", "owner_user_id", "charge_item_code", "active", "updated_at") ON "inventory"."item" TO "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "inventory"."location" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("name", "active") ON "inventory"."location" TO "flowless_app";--> statement-breakpoint

-- The low-stock sweep's cross-tenant finder: organizations licensed for Inventory that have an item with a
-- reorder level, or an open LOW_STOCK exception the sweep may now resolve, in id order after `after_id`.
-- Only organization ids come back; the sweep reads each organization inside withTenant.
CREATE FUNCTION "inventory"."low_stock_organizations"(after_id uuid, batch integer)
RETURNS TABLE(organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT m.organization_id FROM kernel.organization_module AS m
   WHERE m.module = 'inventory'
     AND (after_id IS NULL OR m.organization_id > after_id)
     AND (
       EXISTS (
         SELECT 1 FROM inventory.item AS i
          WHERE i.organization_id = m.organization_id AND i.reorder_level IS NOT NULL AND i.active
       )
       OR EXISTS (
         SELECT 1 FROM kernel.exception AS e
          WHERE e.organization_id = m.organization_id AND e.source = 'inventory' AND e.status <> 'resolved' AND e.type = 'LOW_STOCK'
       )
     )
   ORDER BY m.organization_id
   LIMIT batch
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "inventory"."low_stock_organizations"(uuid, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "inventory"."low_stock_organizations"(uuid, integer) TO "flowless_app";
