-- Custom: grants, guarantees and the pre-tenant lookup for the `portal` schema (U-01, U-04, NF-05),
-- copied from the kernel block of 0001_schema_access.sql. Only flowless_app reaches it.

GRANT USAGE ON SCHEMA "portal" TO "flowless_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "portal" TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "portal" GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "flowless_app";--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "portal" GRANT USAGE, SELECT ON SEQUENCES TO "flowless_app";--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "portal" TO "flowless_app";--> statement-breakpoint

-- Nothing in the portal is ever deleted: identities, links, challenges, codes and sessions are the
-- record of who could see what. Each table may change only the columns that are a state which moves.
REVOKE UPDATE, DELETE, TRUNCATE ON "portal"."customer_identity" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("status", "last_sign_in_at", "disabled_at", "disabled_by_user_id", "disabled_reason") ON "portal"."customer_identity" TO "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "portal"."identity_customer" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("unlinked_at", "unlinked_by_user_id") ON "portal"."identity_customer" TO "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "portal"."otp_challenge" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("attempts", "status", "consumed_at") ON "portal"."otp_challenge" TO "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "portal"."claim_code" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("redeemed_at", "redeemed_by_identity_id", "revoked_at", "revoked_by_user_id") ON "portal"."claim_code" TO "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "portal"."portal_session" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("last_seen_at", "revoked_at") ON "portal"."portal_session" TO "flowless_app";--> statement-breakpoint
-- Branding is configuration (audited with before and after); never deleted.
REVOKE DELETE, TRUNCATE ON "portal"."branding" FROM "flowless_app";--> statement-breakpoint
-- The rate counters are history: insert and select only.
REVOKE UPDATE, DELETE, TRUNCATE ON "portal"."rate_event" FROM "flowless_app";--> statement-breakpoint

-- A challenge leaves `pending` once and never comes back: a verified, locked or superseded code cannot be used again.
CREATE FUNCTION "portal"."guard_otp_challenge"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'a % one-time code cannot change', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "guard_otp_challenge" BEFORE UPDATE ON "portal"."otp_challenge"
FOR EACH ROW EXECUTE FUNCTION "portal"."guard_otp_challenge"();--> statement-breakpoint

-- A claim code is redeemed at most once, never after revocation or expiry, and a redeemed or revoked code never changes again.
CREATE FUNCTION "portal"."guard_claim_code"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.redeemed_at IS NOT NULL OR OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'a redeemed or revoked claim code cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.redeemed_at IS NOT NULL AND NEW.redeemed_at >= OLD.expires_at THEN
    RAISE EXCEPTION 'a claim code cannot be redeemed after it expired' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "guard_claim_code" BEFORE UPDATE ON "portal"."claim_code"
FOR EACH ROW EXECUTE FUNCTION "portal"."guard_claim_code"();--> statement-breakpoint

-- A link is unlinked once: it never comes back (a new link is a new row).
CREATE FUNCTION "portal"."guard_identity_customer"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.unlinked_at IS NOT NULL THEN
    RAISE EXCEPTION 'an unlinked customer link cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "guard_identity_customer" BEFORE UPDATE ON "portal"."identity_customer"
FOR EACH ROW EXECUTE FUNCTION "portal"."guard_identity_customer"();--> statement-breakpoint

-- A portal address carries an organization code before any tenant is known. This is the one controlled
-- lookup across tenants: SECURITY DEFINER, it returns only the id and name of the organization with that
-- code, and only while the portal is licensed for it (an unknown code and an unlicensed one look alike).
CREATE FUNCTION "portal"."organization_by_code"(org_code text)
RETURNS TABLE(id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT o.id, o.name
    FROM auth.organization AS o
    JOIN kernel.organization_module AS m ON m.organization_id = o.id AND m.module = 'portal'
   WHERE lower(o.slug) = lower(btrim(org_code))
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "portal"."organization_by_code"(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "portal"."organization_by_code"(text) TO "flowless_app";
