-- Custom: dispute cases (D-04). The event log is insert-only. A case is never deleted; only its working columns change,
-- and its status changes only as the newest logged event describes, from the status it left; a closed or cancelled
-- case is final.
REVOKE UPDATE, DELETE, TRUNCATE ON "collections"."dispute_event" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "collections"."dispute_case" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("status", "outcome", "rebate_amount", "approval_id", "credit_document_id", "credit_number", "work_order_id", "work_order_code", "complaint_id", "disagreement_id", "closed_at", "updated_at") ON "collections"."dispute_case" TO "flowless_app";--> statement-breakpoint
CREATE FUNCTION "collections"."guard_dispute_case"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status IN ('closed', 'cancelled') THEN
      RAISE EXCEPTION 'A closed dispute case cannot change' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM collections.dispute_event AS e
       WHERE e.organization_id = NEW.organization_id
         AND e.dispute_id = NEW.id
         AND e.seq = (SELECT max(x.seq) FROM collections.dispute_event AS x WHERE x.organization_id = NEW.organization_id AND x.dispute_id = NEW.id)
         AND e.from_status = OLD.status
         AND e.to_status = NEW.status
    ) THEN
      RAISE EXCEPTION 'A dispute case changes status only as its newest logged event describes' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "guard_dispute_case" BEFORE UPDATE ON "collections"."dispute_case"
FOR EACH ROW EXECUTE FUNCTION "collections"."guard_dispute_case"();
