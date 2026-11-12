-- Custom: guarantees for the final-bill-pending log of 0095 (B-12).
-- The grants of 0036 already cover new tables through default privileges.

-- Queue events are history: added, never changed or removed.
REVOKE UPDATE, DELETE, TRUNCATE ON "billing"."final_bill_pending" FROM "flowless_app";--> statement-breakpoint

-- An event continues a pending item: the item exists (its `pending` row), the account and the disconnection event are
-- the item's own, and a closed item (issued, skipped or superseded) takes nothing more.
CREATE FUNCTION "billing"."guard_final_bill_pending"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  head billing.final_bill_pending%ROWTYPE;
BEGIN
  IF NEW.event = 'pending' THEN
    RETURN NEW;
  END IF;
  SELECT * INTO head FROM billing.final_bill_pending AS c
   WHERE c.organization_id = NEW.organization_id AND c.id = NEW.pending_id AND c.event = 'pending';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That final bill item was never recorded' USING ERRCODE = 'check_violation';
  END IF;
  IF head.account_id <> NEW.account_id OR head.disconnection_event_id <> NEW.disconnection_event_id THEN
    RAISE EXCEPTION 'An event cannot change the item''s account or disconnection event' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM billing.final_bill_pending AS c
     WHERE c.organization_id = NEW.organization_id AND c.pending_id = NEW.pending_id AND c.event <> 'pending'
  ) THEN
    RAISE EXCEPTION 'The final bill item is closed; it takes no more events' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE TRIGGER "final_bill_pending_guard"
BEFORE INSERT ON "billing"."final_bill_pending"
FOR EACH ROW EXECUTE FUNCTION "billing"."guard_final_bill_pending"();
