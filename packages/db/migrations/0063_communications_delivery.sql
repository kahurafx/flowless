CREATE TABLE "communications"."callback_inbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"raw_body" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "comms_callback_inbox_dedupe_unique" UNIQUE("organization_id","provider","dedupe_key"),
	CONSTRAINT "comms_callback_inbox_provider_valid" CHECK ("communications"."callback_inbox"."provider" in ('africastalking', 'fake'))
);
--> statement-breakpoint
ALTER TABLE "communications"."callback_inbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "communications"."provider_credential" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"version" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"ciphertext" text NOT NULL,
	"masked" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "comms_credential_version_unique" UNIQUE("organization_id","provider","version"),
	CONSTRAINT "comms_credential_provider_valid" CHECK ("communications"."provider_credential"."provider" in ('africastalking', 'fake')),
	CONSTRAINT "comms_credential_version_positive" CHECK ("communications"."provider_credential"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "communications"."provider_credential" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "communications"."callback_inbox" ADD CONSTRAINT "callback_inbox_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."provider_credential" ADD CONSTRAINT "provider_credential_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."callback_inbox" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."callback_inbox"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."callback_inbox"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."provider_credential" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."provider_credential"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."provider_credential"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);