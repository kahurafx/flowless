-- Custom: grants and guarantees for the `communications` schema (N-01, N-02, N-05, NF-22), copied
-- from the kernel block of 0001_schema_access.sql. Only flowless_app reaches it.

GRANT USAGE ON SCHEMA "communications" TO "flowless_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "communications" TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "communications" GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "communications" GRANT USAGE, SELECT ON SEQUENCES TO "flowless_app";--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "communications" TO "flowless_app";--> statement-breakpoint

-- Receipts and the wallet ledger are history: insert and select only. A wallet correction is an
-- adjustment row; the balance is the sum, never stored.
REVOKE UPDATE, DELETE, TRUNCATE ON "communications"."provider_receipt" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "communications"."wallet_ledger" FROM "flowless_app";--> statement-breakpoint

-- A message is never deleted. Its identity (subject, recipient, template, rendered body) never
-- changes; only delivery columns may, because delivery is a state that moves (queued, submitted,
-- delivered, failed) and the retry count, provider reference and cost arrive later.
REVOKE UPDATE, DELETE, TRUNCATE ON "communications"."message" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("status", "attempts", "next_attempt_at", "provider", "provider_reference", "cost", "currency", "last_error", "submitted_at", "delivered_at", "updated_at") ON "communications"."message" TO "flowless_app";--> statement-breakpoint

-- Worklists keep their rows: a fallback entry is resolved, an opt-out is lifted, never deleted.
REVOKE UPDATE, DELETE, TRUNCATE ON "communications"."fallback_queue" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("resolved_at", "resolved_by_user_id", "resolution") ON "communications"."fallback_queue" TO "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "communications"."opt_out" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("lifted_at") ON "communications"."opt_out" TO "flowless_app";--> statement-breakpoint
-- Campaigns are not deleted; templates are configuration and can be.
REVOKE DELETE, TRUNCATE ON "communications"."campaign" FROM "flowless_app";--> statement-breakpoint
REVOKE TRUNCATE ON "communications"."template" FROM "flowless_app";--> statement-breakpoint

-- N-01: the move table, mirrored from MESSAGE_MOVES in shared-types (a test compares the two).
CREATE FUNCTION "communications"."is_valid_message_move"(from_state text, to_state text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN from_state = 'queued' THEN to_state IN ('submitted', 'failed')
    WHEN from_state = 'submitted' THEN to_state IN ('delivered', 'failed', 'queued')
    WHEN from_state = 'failed' THEN to_state IN ('queued')
    ELSE false
  END
$$;--> statement-breakpoint

CREATE FUNCTION "communications"."guard_message_status"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT "communications"."is_valid_message_move"(OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'message cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE TRIGGER "guard_message_status" BEFORE UPDATE ON "communications"."message"
FOR EACH ROW EXECUTE FUNCTION "communications"."guard_message_status"();
