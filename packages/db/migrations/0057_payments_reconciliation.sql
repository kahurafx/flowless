CREATE TABLE "payments"."reconciliation_item" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"day" date NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"channel" text,
	"provider_reference" text,
	"payment_event_id" uuid,
	"provider_amount" bigint,
	"flowless_amount" bigint,
	"ledger_amount" bigint,
	"difference" bigint DEFAULT 0 NOT NULL,
	"accepted" boolean DEFAULT false NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "reconciliation_item_run_key_unique" UNIQUE("organization_id","run_id","key"),
	CONSTRAINT "reconciliation_item_kind_valid" CHECK ("payments"."reconciliation_item"."kind" in ('matched', 'unverified', 'missed_callback', 'missing_at_provider', 'amount_mismatch', 'duplicate', 'fees', 'ledger_missing', 'ledger_orphan', 'ledger_mismatch'))
);
--> statement-breakpoint
ALTER TABLE "payments"."reconciliation_item" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."reconciliation_resolution" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"day" date NOT NULL,
	"item_key" text NOT NULL,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reconciliation_resolution_key_unique" UNIQUE("organization_id","day","item_key"),
	CONSTRAINT "reconciliation_resolution_reason_present" CHECK (length(btrim("payments"."reconciliation_resolution"."reason")) > 0)
);
--> statement-breakpoint
ALTER TABLE "payments"."reconciliation_resolution" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."reconciliation_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"day" date NOT NULL,
	"run_no" integer NOT NULL,
	"trigger" text NOT NULL,
	"actor_user_id" uuid,
	"time_zone" text NOT NULL,
	"provider_sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"provider_total" bigint,
	"flowless_total" bigint NOT NULL,
	"ledger_total" bigint NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reconciliation_run_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "reconciliation_run_day_no_unique" UNIQUE("organization_id","day","run_no"),
	CONSTRAINT "reconciliation_run_no_positive" CHECK ("payments"."reconciliation_run"."run_no" >= 1),
	CONSTRAINT "reconciliation_run_trigger_valid" CHECK ("payments"."reconciliation_run"."trigger" in ('schedule', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "payments"."reconciliation_run" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payments"."reconciliation_item" ADD CONSTRAINT "reconciliation_item_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."reconciliation_item" ADD CONSTRAINT "reconciliation_item_run_fk" FOREIGN KEY ("organization_id","run_id") REFERENCES "payments"."reconciliation_run"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."reconciliation_resolution" ADD CONSTRAINT "reconciliation_resolution_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."reconciliation_run" ADD CONSTRAINT "reconciliation_run_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reconciliation_item_day_idx" ON "payments"."reconciliation_item" USING btree ("organization_id","day","kind");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."reconciliation_item" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."reconciliation_item"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."reconciliation_item"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."reconciliation_resolution" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."reconciliation_resolution"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."reconciliation_resolution"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."reconciliation_run" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."reconciliation_run"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."reconciliation_run"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);