CREATE SCHEMA "communications";
--> statement-breakpoint
CREATE TABLE "communications"."campaign" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"template_key" text NOT NULL,
	"channel" text NOT NULL,
	"purpose" text DEFAULT 'campaign' NOT NULL,
	"audience" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "campaign_status_valid" CHECK ("communications"."campaign"."status" in ('draft', 'running', 'completed', 'cancelled')),
	CONSTRAINT "campaign_channel_valid" CHECK ("communications"."campaign"."channel" in ('sms', 'email', 'push', 'whatsapp')),
	CONSTRAINT "campaign_purpose_valid" CHECK ("communications"."campaign"."purpose" in ('invoice', 'receipt', 'reminder', 'disconnection_notice', 'reading_request', 'campaign', 'alert', 'other')),
	CONSTRAINT "campaign_name_present" CHECK (length(btrim("communications"."campaign"."name")) > 0)
);
--> statement-breakpoint
ALTER TABLE "communications"."campaign" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "communications"."fallback_queue" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_ref" text NOT NULL,
	"purpose" text NOT NULL,
	"account_id" uuid,
	"campaign_id" uuid,
	"message_id" uuid,
	"reason" text NOT NULL,
	"route" text NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by_user_id" uuid,
	"resolution" text,
	CONSTRAINT "fallback_queue_reason_valid" CHECK ("communications"."fallback_queue"."reason" in ('no_phone', 'placeholder_phone', 'no_email', 'opted_out', 'wallet_empty', 'delivery_failed', 'no_template', 'provider_unavailable')),
	CONSTRAINT "fallback_queue_route_valid" CHECK ("communications"."fallback_queue"."route" in ('portal', 'email', 'print', 'technician')),
	CONSTRAINT "fallback_queue_purpose_valid" CHECK ("communications"."fallback_queue"."purpose" in ('invoice', 'receipt', 'reminder', 'disconnection_notice', 'reading_request', 'campaign', 'alert', 'other')),
	CONSTRAINT "fallback_queue_resolved_together" CHECK (("communications"."fallback_queue"."resolved_at" is null) = ("communications"."fallback_queue"."resolution" is null))
);
--> statement-breakpoint
ALTER TABLE "communications"."fallback_queue" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "communications"."message" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"purpose" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_ref" text NOT NULL,
	"campaign_id" uuid,
	"account_id" uuid,
	"recipient" text NOT NULL,
	"template_key" text NOT NULL,
	"language" text NOT NULL,
	"body" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"provider" text,
	"provider_reference" text,
	"cost" bigint,
	"currency" text,
	"last_error" text,
	"submitted_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "message_dedupe_unique" UNIQUE("organization_id","subject_type","subject_ref","channel","purpose"),
	CONSTRAINT "message_status_valid" CHECK ("communications"."message"."status" in ('queued', 'submitted', 'delivered', 'failed')),
	CONSTRAINT "message_channel_valid" CHECK ("communications"."message"."channel" in ('sms', 'email', 'push', 'whatsapp')),
	CONSTRAINT "message_purpose_valid" CHECK ("communications"."message"."purpose" in ('invoice', 'receipt', 'reminder', 'disconnection_notice', 'reading_request', 'campaign', 'alert', 'other')),
	CONSTRAINT "message_attempts_nonnegative" CHECK ("communications"."message"."attempts" >= 0),
	CONSTRAINT "message_cost_nonnegative" CHECK ("communications"."message"."cost" is null or "communications"."message"."cost" >= 0),
	CONSTRAINT "message_cost_currency" CHECK (("communications"."message"."cost" is null) = ("communications"."message"."currency" is null)),
	CONSTRAINT "message_recipient_present" CHECK (length(btrim("communications"."message"."recipient")) > 0)
);
--> statement-breakpoint
ALTER TABLE "communications"."message" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "communications"."opt_out" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"address" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lifted_at" timestamp with time zone,
	CONSTRAINT "opt_out_address_present" CHECK (length(btrim("communications"."opt_out"."address")) > 0),
	CONSTRAINT "opt_out_channel_valid" CHECK ("communications"."opt_out"."channel" in ('sms', 'email', 'push', 'whatsapp'))
);
--> statement-breakpoint
ALTER TABLE "communications"."opt_out" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "communications"."provider_receipt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_reference" text,
	"outcome" text NOT NULL,
	"detail" text,
	"payload" jsonb NOT NULL,
	"dedupe_key" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_receipt_dedupe_unique" UNIQUE("organization_id","provider","dedupe_key"),
	CONSTRAINT "provider_receipt_outcome_valid" CHECK ("communications"."provider_receipt"."outcome" in ('accepted', 'delivered', 'failed', 'other'))
);
--> statement-breakpoint
ALTER TABLE "communications"."provider_receipt" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "communications"."template" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"key" text NOT NULL,
	"language" text NOT NULL,
	"channel" text NOT NULL,
	"purpose" text DEFAULT 'other' NOT NULL,
	"subject" text,
	"body" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "template_key_unique" UNIQUE("organization_id","key","language","channel"),
	CONSTRAINT "template_key_present" CHECK (length(btrim("communications"."template"."key")) > 0),
	CONSTRAINT "template_language_valid" CHECK ("communications"."template"."language" ~ '^[a-z]{2}(-[A-Za-z]{2,4})?$'),
	CONSTRAINT "template_channel_valid" CHECK ("communications"."template"."channel" in ('sms', 'email', 'push', 'whatsapp')),
	CONSTRAINT "template_purpose_valid" CHECK ("communications"."template"."purpose" in ('invoice', 'receipt', 'reminder', 'disconnection_notice', 'reading_request', 'campaign', 'alert', 'other'))
);
--> statement-breakpoint
ALTER TABLE "communications"."template" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "communications"."wallet_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"message_id" uuid,
	"reference" text,
	"note" text DEFAULT '' NOT NULL,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_ledger_kind_valid" CHECK ("communications"."wallet_ledger"."kind" in ('top_up', 'charge', 'refund', 'adjustment')),
	CONSTRAINT "wallet_ledger_amount_nonzero" CHECK ("communications"."wallet_ledger"."amount" <> 0),
	CONSTRAINT "wallet_ledger_sign" CHECK (("communications"."wallet_ledger"."kind" in ('top_up', 'refund') and "communications"."wallet_ledger"."amount" > 0) or ("communications"."wallet_ledger"."kind" = 'charge' and "communications"."wallet_ledger"."amount" < 0) or "communications"."wallet_ledger"."kind" = 'adjustment'),
	CONSTRAINT "wallet_ledger_currency_valid" CHECK ("communications"."wallet_ledger"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
ALTER TABLE "communications"."wallet_ledger" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "communications"."campaign" ADD CONSTRAINT "campaign_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."fallback_queue" ADD CONSTRAINT "fallback_queue_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."fallback_queue" ADD CONSTRAINT "fallback_queue_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "communications"."message"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."fallback_queue" ADD CONSTRAINT "fallback_queue_campaign_fk" FOREIGN KEY ("organization_id","campaign_id") REFERENCES "communications"."campaign"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."message" ADD CONSTRAINT "message_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."message" ADD CONSTRAINT "message_campaign_fk" FOREIGN KEY ("organization_id","campaign_id") REFERENCES "communications"."campaign"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."opt_out" ADD CONSTRAINT "opt_out_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."provider_receipt" ADD CONSTRAINT "provider_receipt_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."provider_receipt" ADD CONSTRAINT "provider_receipt_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "communications"."message"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."template" ADD CONSTRAINT "template_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."wallet_ledger" ADD CONSTRAINT "wallet_ledger_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."wallet_ledger" ADD CONSTRAINT "wallet_ledger_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "communications"."message"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "campaign_list_idx" ON "communications"."campaign" USING btree ("organization_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "fallback_queue_open_unique" ON "communications"."fallback_queue" USING btree ("organization_id","subject_type","subject_ref","purpose") WHERE "communications"."fallback_queue"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "fallback_queue_list_idx" ON "communications"."fallback_queue" USING btree ("organization_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "message_queue_idx" ON "communications"."message" USING btree ("organization_id","status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "message_list_idx" ON "communications"."message" USING btree ("organization_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "message_campaign_idx" ON "communications"."message" USING btree ("organization_id","campaign_id");--> statement-breakpoint
CREATE UNIQUE INDEX "message_provider_reference_unique" ON "communications"."message" USING btree ("organization_id","provider","provider_reference") WHERE "communications"."message"."provider_reference" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "opt_out_active_unique" ON "communications"."opt_out" USING btree ("organization_id","channel","address") WHERE "communications"."opt_out"."lifted_at" is null;--> statement-breakpoint
CREATE INDEX "provider_receipt_message_idx" ON "communications"."provider_receipt" USING btree ("organization_id","message_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_ledger_message_kind_unique" ON "communications"."wallet_ledger" USING btree ("organization_id","message_id","kind") WHERE "communications"."wallet_ledger"."message_id" is not null and "communications"."wallet_ledger"."kind" in ('charge', 'refund');--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_ledger_reference_unique" ON "communications"."wallet_ledger" USING btree ("organization_id","kind","reference") WHERE "communications"."wallet_ledger"."reference" is not null and "communications"."wallet_ledger"."kind" = 'top_up';--> statement-breakpoint
CREATE INDEX "wallet_ledger_list_idx" ON "communications"."wallet_ledger" USING btree ("organization_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."campaign" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."campaign"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."campaign"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."fallback_queue" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."fallback_queue"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."fallback_queue"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."message" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."message"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."message"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."opt_out" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."opt_out"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."opt_out"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."provider_receipt" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."provider_receipt"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."provider_receipt"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."template" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."template"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."template"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."wallet_ledger" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."wallet_ledger"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."wallet_ledger"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);