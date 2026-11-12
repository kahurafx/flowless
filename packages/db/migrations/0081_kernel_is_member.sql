-- Custom: a membership check for modules that store a user id without a foreign key (Phase 9 P7: a complaint's assignee must
-- belong to the organization). SECURITY DEFINER because flowless_app cannot read the `auth` schema; it answers one boolean for
-- the pair it is given, nothing else.
CREATE FUNCTION "kernel"."is_member"(org_id uuid, member_user_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (SELECT 1 FROM auth.member AS m WHERE m.organization_id = org_id AND m.user_id = member_user_id)
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "kernel"."is_member"(uuid, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "kernel"."is_member"(uuid, uuid) TO "flowless_app";
