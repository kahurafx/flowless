-- Custom: grants and guarantees for the `payments` schema (P-02, P-05, NF-22), copied from the
-- kernel block of 0001_schema_access.sql. Only flowless_app reaches it.

GRANT USAGE ON SCHEMA "payments" TO "flowless_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "payments" TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "payments" GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "payments" GRANT USAGE, SELECT ON SEQUENCES TO "flowless_app";--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "payments" TO "flowless_app";--> statement-breakpoint

-- Raw events and the state log are history: the app role may only insert and select.
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."payment_event" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."payment_transition" FROM "flowless_app";--> statement-breakpoint

-- P-05: the move table, mirrored from PAYMENT_MOVES in shared-types (a test compares the two).
CREATE FUNCTION "payments"."is_valid_move"(from_state text, to_state text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN from_state IS NULL THEN to_state IN ('initiated', 'pending', 'received', 'duplicate')
    WHEN from_state = 'initiated' THEN to_state IN ('pending', 'received', 'failed')
    WHEN from_state = 'pending' THEN to_state IN ('received', 'failed')
    WHEN from_state = 'received' THEN to_state IN ('matched', 'unmatched')
    WHEN from_state = 'matched' THEN to_state IN ('allocated', 'reversed')
    WHEN from_state = 'unmatched' THEN to_state IN ('matched', 'reversed')
    WHEN from_state = 'allocated' THEN to_state IN ('reconciled', 'reversed')
    WHEN from_state = 'reconciled' THEN to_state IN ('reversed')
    ELSE false
  END
$$;--> statement-breakpoint

-- A transition starts where the previous one ended, follows the move table, and follows steps without gaps.
CREATE FUNCTION "payments"."guard_payment_transition"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  prev payments.payment_transition%ROWTYPE;
BEGIN
  IF NEW.step = 1 THEN
    IF NOT payments.is_valid_move(NULL, NEW.to_state) THEN
      RAISE EXCEPTION 'A payment cannot start in %', NEW.to_state USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO prev FROM payments.payment_transition AS t
   WHERE t.organization_id = NEW.organization_id AND t.payment_event_id = NEW.payment_event_id AND t.step = NEW.step - 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment % has no step %', NEW.payment_event_id, NEW.step - 1 USING ERRCODE = 'check_violation';
  END IF;
  IF prev.to_state IS DISTINCT FROM NEW.from_state THEN
    RAISE EXCEPTION 'Payment % is % and cannot move from %', NEW.payment_event_id, prev.to_state, NEW.from_state USING ERRCODE = 'check_violation';
  END IF;
  IF NOT payments.is_valid_move(NEW.from_state, NEW.to_state) THEN
    RAISE EXCEPTION 'A payment cannot move from % to %', NEW.from_state, NEW.to_state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE TRIGGER "payment_transition_guard"
BEFORE INSERT ON "payments"."payment_transition"
FOR EACH ROW EXECUTE FUNCTION "payments"."guard_payment_transition"();
