-- Custom: guarantees and cross-tenant lookups for the public API and webhooks (K-11).
-- Table grants come from the kernel schema's default privileges (0001_schema_access.sql).

-- The attempt log is history: the app role may only insert and select.
REVOKE UPDATE, DELETE, TRUNCATE ON "kernel"."webhook_attempt" FROM "flowless_app";--> statement-breakpoint

-- A request carries an API key before any tenant is known. This is the one controlled lookup
-- across tenants: SECURITY DEFINER, it returns only the organization of a key prefix. The
-- secret is then checked inside that organization's transaction (RLS applies from there).
CREATE FUNCTION "kernel"."api_key_organization"(key_prefix text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT k.organization_id FROM kernel.api_key AS k WHERE k.prefix = key_prefix
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION "kernel"."api_key_organization"(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "kernel"."api_key_organization"(text) TO "flowless_app";--> statement-breakpoint

-- The worker finds due webhook deliveries across tenants, like claim_outbox: leases a batch
-- (FOR UPDATE SKIP LOCKED, so workers never take the same one); a lease that expires makes the
-- delivery due again. Everything after the claim runs inside withTenant for the delivery's tenant.
CREATE FUNCTION "kernel"."claim_webhook_deliveries"(batch integer, lease_seconds integer)
RETURNS TABLE(id uuid, organization_id uuid)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH claimed AS (
    UPDATE kernel.webhook_delivery AS d
       SET next_attempt_at = clock_timestamp() + make_interval(secs => lease_seconds)
     WHERE d.id IN (
       SELECT x.id FROM kernel.webhook_delivery AS x
        WHERE x.status = 'pending' AND x.next_attempt_at <= clock_timestamp()
        ORDER BY x.next_attempt_at, x.id
        LIMIT batch
        FOR UPDATE SKIP LOCKED
     )
    RETURNING d.id, d.organization_id, d.next_attempt_at
  )
  SELECT c.id, c.organization_id FROM claimed AS c
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION "kernel"."claim_webhook_deliveries"(integer, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "kernel"."claim_webhook_deliveries"(integer, integer) TO "flowless_app";
