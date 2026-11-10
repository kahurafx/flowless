CREATE TABLE "payments"."callback_inbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"raw_body" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "callback_inbox_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "callback_inbox_dedupe_unique" UNIQUE("organization_id","provider","dedupe_key"),
	CONSTRAINT "callback_inbox_provider_valid" CHECK ("payments"."callback_inbox"."provider" in ('mpesa', 'bank', 'card'))
);
--> statement-breakpoint
ALTER TABLE "payments"."callback_inbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."callback_result" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"inbox_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"payment_event_id" uuid,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "callback_result_inbox_unique" UNIQUE("organization_id","inbox_id"),
	CONSTRAINT "callback_result_outcome_valid" CHECK ("payments"."callback_result"."outcome" in ('processed', 'ignored'))
);
--> statement-breakpoint
ALTER TABLE "payments"."callback_result" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."provider_credential" (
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
	CONSTRAINT "provider_credential_version_unique" UNIQUE("organization_id","provider","version"),
	CONSTRAINT "provider_credential_provider_valid" CHECK ("payments"."provider_credential"."provider" in ('mpesa', 'bank', 'card')),
	CONSTRAINT "provider_credential_version_positive" CHECK ("payments"."provider_credential"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "payments"."provider_credential" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payments"."callback_inbox" ADD CONSTRAINT "callback_inbox_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."callback_result" ADD CONSTRAINT "callback_result_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."callback_result" ADD CONSTRAINT "callback_result_inbox_fk" FOREIGN KEY ("organization_id","inbox_id") REFERENCES "payments"."callback_inbox"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."provider_credential" ADD CONSTRAINT "provider_credential_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "callback_inbox_received_idx" ON "payments"."callback_inbox" USING btree ("organization_id","received_at" DESC NULLS LAST);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."callback_inbox" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."callback_inbox"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."callback_inbox"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."callback_result" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."callback_result"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."callback_result"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."provider_credential" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."provider_credential"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."provider_credential"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);