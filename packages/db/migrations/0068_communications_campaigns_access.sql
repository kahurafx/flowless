-- Custom: N-03 campaign members and N-06 reminder fees are history (insert and select only), and the
-- kernel's one door to the roster of the current organization, for alerts to the people who hold a permission.
REVOKE UPDATE, DELETE, TRUNCATE ON "communications"."campaign_member" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "communications"."reminder_fee" FROM "flowless_app";--> statement-breakpoint

-- The app role cannot read the `auth` schema. This returns the members (user and role) of the organization
-- the session is scoped to (`app.organization_id`) and nobody else's, so a notice can reach the holders of a permission.
CREATE FUNCTION "kernel"."organization_member_roles"()
RETURNS TABLE (user_id uuid, role text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.user_id, m.role FROM auth.member AS m
   WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "kernel"."organization_member_roles"() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "kernel"."organization_member_roles"() TO "flowless_app";
