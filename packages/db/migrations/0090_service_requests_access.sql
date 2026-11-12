-- Custom: a service request (D-03) is never deleted; it closes once. Only the closing columns can change, and
-- only while it is open (the default privileges of 0086 granted the table to flowless_app).
REVOKE UPDATE, DELETE, TRUNCATE ON "collections"."service_request" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("closed_at", "result", "result_note") ON "collections"."service_request" TO "flowless_app";--> statement-breakpoint
CREATE FUNCTION "collections"."guard_service_request"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'A closed service request cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "guard_service_request" BEFORE UPDATE ON "collections"."service_request"
FOR EACH ROW EXECUTE FUNCTION "collections"."guard_service_request"();
