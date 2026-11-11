CREATE SCHEMA "portal";
--> statement-breakpoint
CREATE TABLE "portal"."branding" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"display_name" text NOT NULL,
	"logo_url" text,
	"primary_color" text,
	"accent_color" text,
	"support_phone" text,
	"support_email" text,
	"terms_text" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by_user_id" uuid,
	CONSTRAINT "branding_organization_unique" UNIQUE("organization_id"),
	CONSTRAINT "branding_name_present" CHECK (length(btrim("portal"."branding"."display_name")) > 0),
	CONSTRAINT "branding_colors_hex" CHECK (("portal"."branding"."primary_color" is null or "portal"."branding"."primary_color" ~ '^#[0-9a-fA-F]{6}$') and ("portal"."branding"."accent_color" is null or "portal"."branding"."accent_color" ~ '^#[0-9a-fA-F]{6}$')),
	CONSTRAINT "branding_logo_https" CHECK ("portal"."branding"."logo_url" is null or "portal"."branding"."logo_url" like 'https://%')
);
--> statement-breakpoint
ALTER TABLE "portal"."branding" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "portal"."claim_code" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"reason" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redeemed_at" timestamp with time zone,
	"redeemed_by_identity_id" uuid,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" uuid,
	CONSTRAINT "claim_code_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "claim_code_redeemed_pair" CHECK (("portal"."claim_code"."redeemed_at" is null) = ("portal"."claim_code"."redeemed_by_identity_id" is null))
);
--> statement-breakpoint
ALTER TABLE "portal"."claim_code" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "portal"."customer_identity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"phone" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"last_sign_in_at" timestamp with time zone,
	"disabled_at" timestamp with time zone,
	"disabled_by_user_id" uuid,
	"disabled_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_identity_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "customer_identity_phone_unique" UNIQUE("organization_id","phone"),
	CONSTRAINT "customer_identity_status_valid" CHECK ("portal"."customer_identity"."status" in ('active', 'disabled')),
	CONSTRAINT "customer_identity_disabled_has_time" CHECK ("portal"."customer_identity"."status" = 'active' or "portal"."customer_identity"."disabled_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "portal"."customer_identity" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "portal"."identity_customer" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"via" text NOT NULL,
	"claim_code_id" uuid,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"unlinked_at" timestamp with time zone,
	"unlinked_by_user_id" uuid,
	CONSTRAINT "identity_customer_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "identity_customer_via_valid" CHECK ("portal"."identity_customer"."via" in ('phone_match', 'claim_code')),
	CONSTRAINT "identity_customer_claim_needs_code" CHECK ("portal"."identity_customer"."via" <> 'claim_code' or "portal"."identity_customer"."claim_code_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "portal"."identity_customer" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "portal"."otp_challenge" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"phone" text NOT NULL,
	"code_hash" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer NOT NULL,
	"deliverable" boolean NOT NULL,
	"claim_code_id" uuid,
	"delivery_ref" text,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "otp_challenge_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "otp_challenge_status_valid" CHECK ("portal"."otp_challenge"."status" in ('pending', 'verified', 'locked', 'superseded')),
	CONSTRAINT "otp_challenge_attempts_valid" CHECK ("portal"."otp_challenge"."attempts" >= 0 and "portal"."otp_challenge"."max_attempts" > 0)
);
--> statement-breakpoint
ALTER TABLE "portal"."otp_challenge" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "portal"."portal_session" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "portal_session_organization_id_id_unique" UNIQUE("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "portal"."portal_session" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "portal"."rate_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"key_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rate_event_kind_valid" CHECK ("portal"."rate_event"."kind" in ('otp_request', 'otp_fail', 'claim_fail', 'claim_request'))
);
--> statement-breakpoint
ALTER TABLE "portal"."rate_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "portal"."branding" ADD CONSTRAINT "branding_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."claim_code" ADD CONSTRAINT "claim_code_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."claim_code" ADD CONSTRAINT "claim_code_identity_fk" FOREIGN KEY ("organization_id","redeemed_by_identity_id") REFERENCES "portal"."customer_identity"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."customer_identity" ADD CONSTRAINT "customer_identity_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."identity_customer" ADD CONSTRAINT "identity_customer_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."identity_customer" ADD CONSTRAINT "identity_customer_identity_fk" FOREIGN KEY ("organization_id","identity_id") REFERENCES "portal"."customer_identity"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."otp_challenge" ADD CONSTRAINT "otp_challenge_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."portal_session" ADD CONSTRAINT "portal_session_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."portal_session" ADD CONSTRAINT "portal_session_identity_fk" FOREIGN KEY ("organization_id","identity_id") REFERENCES "portal"."customer_identity"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."rate_event" ADD CONSTRAINT "rate_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "claim_code_hash_unique" ON "portal"."claim_code" USING btree ("organization_id","code_hash");--> statement-breakpoint
CREATE INDEX "claim_code_customer_idx" ON "portal"."claim_code" USING btree ("organization_id","customer_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "identity_customer_active_unique" ON "portal"."identity_customer" USING btree ("organization_id","identity_id","customer_id") WHERE "portal"."identity_customer"."unlinked_at" is null;--> statement-breakpoint
CREATE INDEX "identity_customer_customer_idx" ON "portal"."identity_customer" USING btree ("organization_id","customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "otp_challenge_pending_unique" ON "portal"."otp_challenge" USING btree ("organization_id","phone") WHERE "portal"."otp_challenge"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "otp_challenge_phone_idx" ON "portal"."otp_challenge" USING btree ("organization_id","phone","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "portal_session_token_unique" ON "portal"."portal_session" USING btree ("organization_id","token_hash");--> statement-breakpoint
CREATE INDEX "portal_session_identity_idx" ON "portal"."portal_session" USING btree ("organization_id","identity_id");--> statement-breakpoint
CREATE INDEX "rate_event_window_idx" ON "portal"."rate_event" USING btree ("organization_id","kind","key_hash","created_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."branding" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("portal"."branding"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("portal"."branding"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."claim_code" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("portal"."claim_code"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("portal"."claim_code"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."customer_identity" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("portal"."customer_identity"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("portal"."customer_identity"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."identity_customer" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("portal"."identity_customer"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("portal"."identity_customer"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."otp_challenge" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("portal"."otp_challenge"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("portal"."otp_challenge"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."portal_session" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("portal"."portal_session"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("portal"."portal_session"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."rate_event" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("portal"."rate_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("portal"."rate_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);