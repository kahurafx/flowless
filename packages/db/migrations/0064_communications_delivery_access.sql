-- Custom: C2 delivery. Credential versions and callback inbox rows are history: the app role may
-- only insert and select (default privileges from 0062 grant the rest).
REVOKE UPDATE, DELETE, TRUNCATE ON "communications"."provider_credential" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "communications"."callback_inbox" FROM "flowless_app";--> statement-breakpoint

-- The delivery sweep's one cross-tenant read: organizations licensed for Communications that have
-- a message waiting to be sent (queued) or waiting for its delivery report (submitted), in id
-- order after `after_id`. Only ids come back; the sweep then works inside withTenant.
CREATE FUNCTION "communications"."delivery_organizations"(after_id uuid, batch integer)
RETURNS TABLE(organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT m.organization_id FROM kernel.organization_module AS m
   WHERE m.module = 'communications'
     AND (after_id IS NULL OR m.organization_id > after_id)
     AND EXISTS (
       SELECT 1 FROM communications.message AS x
        WHERE x.organization_id = m.organization_id
          AND (x.status = 'submitted' OR (x.status = 'queued' AND (x.next_attempt_at IS NULL OR x.next_attempt_at <= now())))
     )
   ORDER BY m.organization_id
   LIMIT batch
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION "communications"."delivery_organizations"(uuid, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "communications"."delivery_organizations"(uuid, integer) TO "flowless_app";
