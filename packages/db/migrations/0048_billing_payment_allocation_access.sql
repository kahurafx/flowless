-- Custom: guarantees for payment allocations (P-04, NF-22). The grants of 0036 cover the table
-- through default privileges; allocations are history, so the app role may only insert and select.
REVOKE UPDATE, DELETE, TRUNCATE ON "billing"."payment_allocation" FROM "flowless_app";--> statement-breakpoint

-- A reversing row mirrors the allocation it reverses exactly (same event, account, kind, document,
-- currency and amount), so a payment can only be undone in full.
CREATE FUNCTION "billing"."guard_payment_allocation"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  orig billing.payment_allocation%ROWTYPE;
BEGIN
  IF NEW.reverses_allocation_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO orig FROM billing.payment_allocation AS a
   WHERE a.organization_id = NEW.organization_id AND a.id = NEW.reverses_allocation_id;
  IF NOT FOUND OR orig.reverses_allocation_id IS NOT NULL THEN
    RAISE EXCEPTION 'A reversal must mirror an original allocation' USING ERRCODE = 'check_violation';
  END IF;
  IF orig.payment_event_id <> NEW.payment_event_id OR orig.account_id <> NEW.account_id OR orig.kind <> NEW.kind
     OR orig.document_id IS DISTINCT FROM NEW.document_id OR orig.currency <> NEW.currency OR orig.amount <> NEW.amount THEN
    RAISE EXCEPTION 'A reversal must mirror its allocation exactly' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE TRIGGER "payment_allocation_guard"
BEFORE INSERT ON "billing"."payment_allocation"
FOR EACH ROW EXECUTE FUNCTION "billing"."guard_payment_allocation"();
