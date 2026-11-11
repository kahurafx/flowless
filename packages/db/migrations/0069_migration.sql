CREATE SCHEMA "migration";
--> statement-breakpoint
CREATE TABLE "migration"."import_batch" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"tier" text NOT NULL,
	"status" text DEFAULT 'uploading' NOT NULL,
	"mappings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"validation_run" integer DEFAULT 0 NOT NULL,
	"failure_reason" text,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"committed_at" timestamp with time zone,
	"rolled_back_at" timestamp with time zone,
	CONSTRAINT "import_batch_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "import_batch_status_valid" CHECK ("migration"."import_batch"."status" in ('uploading', 'staged', 'validated', 'dry_run_ready', 'committing', 'committed', 'failed', 'rolled_back')),
	CONSTRAINT "import_batch_tier_valid" CHECK ("migration"."import_batch"."tier" in ('A', 'B', 'C')),
	CONSTRAINT "import_batch_name_present" CHECK (length(btrim("migration"."import_batch"."name")) > 0)
);
--> statement-breakpoint
ALTER TABLE "migration"."import_batch" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "migration"."import_error" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"entity" text,
	"staged_row_id" uuid,
	"row_number" integer,
	"source_row" integer,
	"legacy_id" text,
	"column" text,
	"message" text NOT NULL,
	"run" integer NOT NULL,
	"stage" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_error_stage_valid" CHECK ("migration"."import_error"."stage" in ('file', 'validate', 'commit'))
);
--> statement-breakpoint
ALTER TABLE "migration"."import_error" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "migration"."import_file" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"file_name" text NOT NULL,
	"source_name" text DEFAULT '' NOT NULL,
	"entity" text NOT NULL,
	"part" integer NOT NULL,
	"headers" jsonb NOT NULL,
	"row_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_file_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "import_file_source_unique" UNIQUE("batch_id","file_id","source_name"),
	CONSTRAINT "import_file_entity_valid" CHECK ("migration"."import_file"."entity" in ('hierarchy', 'categories', 'tariffs', 'customers', 'contacts', 'accounts', 'service_points', 'meters', 'last_readings', 'opening_balances', 'reading_history', 'invoice_history', 'payment_history', 'adjustment_history'))
);
--> statement-breakpoint
ALTER TABLE "migration"."import_file" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "migration"."legacy_map" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"entity" text NOT NULL,
	"legacy_id" text NOT NULL,
	"flowless_id" text NOT NULL,
	"batch_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rolled_back_at" timestamp with time zone,
	CONSTRAINT "legacy_map_legacy_id_present" CHECK (length(btrim("migration"."legacy_map"."legacy_id")) > 0)
);
--> statement-breakpoint
ALTER TABLE "migration"."legacy_map" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "migration"."staged_row" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"import_file_id" uuid NOT NULL,
	"entity" text NOT NULL,
	"row_number" integer NOT NULL,
	"source_row" integer NOT NULL,
	"legacy_id" text,
	"raw" jsonb NOT NULL,
	"mapped" jsonb,
	"status" text DEFAULT 'staged' NOT NULL,
	"flowless_id" text,
	CONSTRAINT "staged_row_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "staged_row_number_unique" UNIQUE("batch_id","entity","row_number"),
	CONSTRAINT "staged_row_status_valid" CHECK ("migration"."staged_row"."status" in ('staged', 'valid', 'invalid', 'committed', 'skipped', 'failed', 'rolled_back'))
);
--> statement-breakpoint
ALTER TABLE "migration"."staged_row" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "migration"."import_batch" ADD CONSTRAINT "import_batch_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration"."import_error" ADD CONSTRAINT "import_error_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration"."import_error" ADD CONSTRAINT "import_error_batch_fk" FOREIGN KEY ("organization_id","batch_id") REFERENCES "migration"."import_batch"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration"."import_file" ADD CONSTRAINT "import_file_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration"."import_file" ADD CONSTRAINT "import_file_batch_fk" FOREIGN KEY ("organization_id","batch_id") REFERENCES "migration"."import_batch"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration"."legacy_map" ADD CONSTRAINT "legacy_map_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration"."legacy_map" ADD CONSTRAINT "legacy_map_batch_fk" FOREIGN KEY ("organization_id","batch_id") REFERENCES "migration"."import_batch"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration"."staged_row" ADD CONSTRAINT "staged_row_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration"."staged_row" ADD CONSTRAINT "staged_row_batch_fk" FOREIGN KEY ("organization_id","batch_id") REFERENCES "migration"."import_batch"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration"."staged_row" ADD CONSTRAINT "staged_row_file_fk" FOREIGN KEY ("organization_id","import_file_id") REFERENCES "migration"."import_file"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "import_batch_status_idx" ON "migration"."import_batch" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "import_error_batch_idx" ON "migration"."import_error" USING btree ("batch_id","run");--> statement-breakpoint
CREATE UNIQUE INDEX "legacy_map_live_unique" ON "migration"."legacy_map" USING btree ("organization_id","entity","legacy_id") WHERE "migration"."legacy_map"."rolled_back_at" is null;--> statement-breakpoint
CREATE INDEX "legacy_map_batch_idx" ON "migration"."legacy_map" USING btree ("batch_id","entity");--> statement-breakpoint
CREATE INDEX "staged_row_work_idx" ON "migration"."staged_row" USING btree ("batch_id","entity","status","row_number");--> statement-breakpoint
CREATE INDEX "staged_row_legacy_idx" ON "migration"."staged_row" USING btree ("batch_id","entity","legacy_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration"."import_batch" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("migration"."import_batch"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("migration"."import_batch"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration"."import_error" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("migration"."import_error"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("migration"."import_error"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration"."import_file" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("migration"."import_file"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("migration"."import_file"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration"."legacy_map" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("migration"."legacy_map"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("migration"."legacy_map"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration"."staged_row" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("migration"."staged_row"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("migration"."staged_row"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);