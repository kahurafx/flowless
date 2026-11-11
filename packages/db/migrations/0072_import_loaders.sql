ALTER TABLE "accounts"."account_command" DROP CONSTRAINT "account_command_kind_valid";--> statement-breakpoint
ALTER TABLE "migration"."import_file" DROP CONSTRAINT "import_file_entity_valid";--> statement-breakpoint
ALTER TABLE "kernel"."outbox_event" ADD COLUMN "replay_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "accounts"."account_command" ADD CONSTRAINT "account_command_kind_valid" CHECK ("accounts"."account_command"."kind" in ('activate', 'mark_pending_payment', 'make_dormant', 'reactivate', 'terminate', 'disconnect_service', 'reconnect_service', 'write_off_decided', 'succeed', 'change_name', 'relocate', 'import'));--> statement-breakpoint
ALTER TABLE "migration"."import_file" ADD CONSTRAINT "import_file_entity_valid" CHECK ("migration"."import_file"."entity" in ('hierarchy', 'categories', 'tariffs', 'charge_items', 'customers', 'contacts', 'accounts', 'service_points', 'meters', 'last_readings', 'opening_balances', 'reading_history', 'invoice_history', 'payment_history', 'adjustment_history'));--> statement-breakpoint

-- Custom (Phase 8 M3). Replay-only events (Q-05): `kernel.outbox_event.replay_only` marks an event an import
-- wrote. The dispatcher hands it to consumers with replay = true (and still records the receipt), so a consumer
-- with an outside effect (SMS, webhooks, billing) skips it. claim_outbox returns the flag.
DROP FUNCTION "kernel"."claim_outbox"(integer, integer);--> statement-breakpoint
CREATE FUNCTION "kernel"."claim_outbox"(batch integer, lease_seconds integer)
RETURNS TABLE(id uuid, organization_id uuid, type text, version integer, payload jsonb, attempts integer, replay_only boolean)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH claimed AS (
    UPDATE kernel.outbox_event AS e
       SET available_at = clock_timestamp() + make_interval(secs => lease_seconds),
           attempts = e.attempts + 1
     WHERE e.id IN (
       SELECT d.id FROM kernel.outbox_event AS d
        WHERE d.status = 'pending' AND d.available_at <= clock_timestamp()
        ORDER BY d.occurred_at, d.id
        LIMIT batch
        FOR UPDATE SKIP LOCKED
     )
    RETURNING e.id, e.organization_id, e.type, e.version, e.payload, e.attempts, e.occurred_at, e.replay_only
  )
  SELECT c.id, c.organization_id, c.type, c.version, c.payload, c.attempts, c.replay_only FROM claimed AS c ORDER BY c.occurred_at, c.id
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "kernel"."claim_outbox"(integer, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "kernel"."claim_outbox"(integer, integer) TO "flowless_app";--> statement-breakpoint

-- Rolling back an import deletes the accounts, holder rows, `import` command rows and service points it made
-- (like customers in 0071). The app role has DELETE, but a trigger refuses unless the transaction says it is an
-- import rollback (`flowless.import_rollback` = 'on'); only `import` command rows may go, never a later command.
-- An account or service point that other rows still reference (applications, relocations, checks) cannot go: the
-- foreign keys refuse, and the loader reports the row as blocked.
GRANT DELETE ON "accounts"."account" TO "flowless_app";--> statement-breakpoint
GRANT DELETE ON "accounts"."service_point" TO "flowless_app";--> statement-breakpoint
GRANT DELETE ON "accounts"."account_holder" TO "flowless_app";--> statement-breakpoint
GRANT DELETE ON "accounts"."account_command" TO "flowless_app";--> statement-breakpoint

CREATE FUNCTION "accounts"."guard_import_rollback_delete"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('flowless.import_rollback', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION '% rows are never deleted, except by rolling back the import that created them', TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END;
$$;--> statement-breakpoint

CREATE FUNCTION "accounts"."guard_command_import_delete"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('flowless.import_rollback', true) IS DISTINCT FROM 'on' OR OLD.kind <> 'import' THEN
    RAISE EXCEPTION 'Only the import row of an account''s command log can be deleted, and only by an import rollback'
      USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END;
$$;--> statement-breakpoint

CREATE TRIGGER "account_guard_delete" BEFORE DELETE ON "accounts"."account" FOR EACH ROW EXECUTE FUNCTION "accounts"."guard_import_rollback_delete"();--> statement-breakpoint
CREATE TRIGGER "service_point_guard_delete" BEFORE DELETE ON "accounts"."service_point" FOR EACH ROW EXECUTE FUNCTION "accounts"."guard_import_rollback_delete"();--> statement-breakpoint
CREATE TRIGGER "account_holder_guard_delete" BEFORE DELETE ON "accounts"."account_holder" FOR EACH ROW EXECUTE FUNCTION "accounts"."guard_import_rollback_delete"();--> statement-breakpoint
CREATE TRIGGER "account_command_guard_delete" BEFORE DELETE ON "accounts"."account_command" FOR EACH ROW EXECUTE FUNCTION "accounts"."guard_command_import_delete"();
