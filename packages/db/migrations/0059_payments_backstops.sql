CREATE TABLE "payments"."payment_alias" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"payment_event_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"kind" text DEFAULT 'receipt_number' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_alias_reference_unique" UNIQUE("organization_id","reference"),
	CONSTRAINT "payment_alias_reference_present" CHECK (length(btrim("payments"."payment_alias"."reference")) > 0 and "payments"."payment_alias"."reference" = btrim("payments"."payment_alias"."reference"))
);
--> statement-breakpoint
ALTER TABLE "payments"."payment_alias" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."payment_claim" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"transaction_code" text NOT NULL,
	"account_number" text NOT NULL,
	"account_id" uuid,
	"claimed_by_user_id" uuid,
	"source" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_claim_organization_id_id_unique" UNIQUE("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "payments"."payment_claim" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."payment_claim_resolution" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"claim_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"payment_event_id" uuid,
	"decided_by_user_id" uuid,
	"reason" text DEFAULT '' NOT NULL,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_claim_resolution_claim_unique" UNIQUE("organization_id","claim_id"),
	CONSTRAINT "payment_claim_resolution_outcome_valid" CHECK ("payments"."payment_claim_resolution"."outcome" in ('confirmed', 'rejected', 'superseded'))
);
--> statement-breakpoint
ALTER TABLE "payments"."payment_claim_resolution" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."statement_batch" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"file_name" text NOT NULL,
	"channel" text NOT NULL,
	"format" jsonb NOT NULL,
	"row_count" integer NOT NULL,
	"valid_count" integer NOT NULL,
	"error_count" integer NOT NULL,
	"skipped_count" integer NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "statement_batch_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "statement_batch_channel_valid" CHECK ("payments"."statement_batch"."channel" in ('bank', 'card', 'mpesa_c2b')),
	CONSTRAINT "statement_batch_counts" CHECK ("payments"."statement_batch"."row_count" >= 0 and "payments"."statement_batch"."valid_count" + "payments"."statement_batch"."error_count" + "payments"."statement_batch"."skipped_count" = "payments"."statement_batch"."row_count")
);
--> statement-breakpoint
ALTER TABLE "payments"."statement_batch" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."statement_commit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"committed_by_user_id" uuid NOT NULL,
	"committed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "statement_commit_batch_unique" UNIQUE("organization_id","batch_id")
);
--> statement-breakpoint
ALTER TABLE "payments"."statement_commit" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."statement_row" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"row_number" integer NOT NULL,
	"raw" text NOT NULL,
	"reference" text,
	"amount" bigint,
	"currency" text,
	"occurred_at" timestamp with time zone,
	"account_reference" text,
	"payer_name" text,
	"payer_phone" text,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"skip_reason" text,
	CONSTRAINT "statement_row_unique" UNIQUE("organization_id","batch_id","row_number")
);
--> statement-breakpoint
ALTER TABLE "payments"."statement_row" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."statement_row_outcome" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"row_number" integer NOT NULL,
	"outcome" text NOT NULL,
	"payment_event_id" uuid,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "statement_row_outcome_unique" UNIQUE("organization_id","batch_id","row_number"),
	CONSTRAINT "statement_row_outcome_valid" CHECK ("payments"."statement_row_outcome"."outcome" in ('recorded', 'advanced', 'duplicate', 'rejected', 'skipped', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "payments"."statement_row_outcome" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payments"."payment_alias" ADD CONSTRAINT "payment_alias_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."payment_alias" ADD CONSTRAINT "payment_alias_event_fk" FOREIGN KEY ("organization_id","payment_event_id") REFERENCES "payments"."payment_event"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."payment_claim" ADD CONSTRAINT "payment_claim_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."payment_claim_resolution" ADD CONSTRAINT "payment_claim_resolution_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."payment_claim_resolution" ADD CONSTRAINT "payment_claim_resolution_claim_fk" FOREIGN KEY ("organization_id","claim_id") REFERENCES "payments"."payment_claim"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."statement_batch" ADD CONSTRAINT "statement_batch_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."statement_commit" ADD CONSTRAINT "statement_commit_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."statement_commit" ADD CONSTRAINT "statement_commit_batch_fk" FOREIGN KEY ("organization_id","batch_id") REFERENCES "payments"."statement_batch"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."statement_row" ADD CONSTRAINT "statement_row_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."statement_row" ADD CONSTRAINT "statement_row_batch_fk" FOREIGN KEY ("organization_id","batch_id") REFERENCES "payments"."statement_batch"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."statement_row_outcome" ADD CONSTRAINT "statement_row_outcome_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."statement_row_outcome" ADD CONSTRAINT "statement_row_outcome_row_fk" FOREIGN KEY ("organization_id","batch_id","row_number") REFERENCES "payments"."statement_row"("organization_id","batch_id","row_number") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_alias_event_idx" ON "payments"."payment_alias" USING btree ("organization_id","payment_event_id");--> statement-breakpoint
CREATE INDEX "payment_claim_code_idx" ON "payments"."payment_claim" USING btree ("organization_id","transaction_code");--> statement-breakpoint
CREATE INDEX "payment_claim_account_idx" ON "payments"."payment_claim" USING btree ("organization_id","account_id") WHERE "payments"."payment_claim"."account_id" is not null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."payment_alias" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."payment_alias"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."payment_alias"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."payment_claim" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."payment_claim"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."payment_claim"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."payment_claim_resolution" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."payment_claim_resolution"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."payment_claim_resolution"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."statement_batch" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."statement_batch"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."statement_batch"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."statement_commit" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."statement_commit"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."statement_commit"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."statement_row" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."statement_row"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."statement_row"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."statement_row_outcome" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."statement_row_outcome"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."statement_row_outcome"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);