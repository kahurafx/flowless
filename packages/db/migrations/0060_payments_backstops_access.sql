-- Custom: P6-5 backstops. Aliases, statement batches, rows, commits and outcomes, claims and claim
-- resolutions are history: the app role may only insert and select (default privileges from 0050 grant the rest).
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."payment_alias" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."statement_batch" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."statement_row" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."statement_commit" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."statement_row_outcome" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."payment_claim" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."payment_claim_resolution" FROM "flowless_app";--> statement-breakpoint

-- The polling sweep's one cross-tenant read: organizations licensed for Payments that have a payment
-- whose newest state is `initiated` or `pending`, in id order after `after_id`. Only ids come back;
-- the sweep then reads each organization's setting and credentials inside withTenant.
CREATE FUNCTION "payments"."polling_organizations"(after_id uuid, batch integer)
RETURNS TABLE(organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT m.organization_id FROM kernel.organization_module AS m
   WHERE m.module = 'payments'
     AND (after_id IS NULL OR m.organization_id > after_id)
     AND EXISTS (
       SELECT 1 FROM payments.payment_transition AS t
        WHERE t.organization_id = m.organization_id
          AND t.to_state IN ('initiated', 'pending')
          AND NOT EXISTS (
            SELECT 1 FROM payments.payment_transition AS n
             WHERE n.organization_id = t.organization_id AND n.payment_event_id = t.payment_event_id AND n.step > t.step
          )
     )
   ORDER BY m.organization_id
   LIMIT batch
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION "payments"."polling_organizations"(uuid, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "payments"."polling_organizations"(uuid, integer) TO "flowless_app";
