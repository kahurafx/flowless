CREATE TABLE "migration"."legacy_comparison" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"legacy_id" text NOT NULL,
	"account_legacy_id" text NOT NULL,
	"period" text NOT NULL,
	"legacy_units" numeric(20, 6),
	"legacy_billed" bigint,
	"legacy_closing" bigint,
	"legacy_invoice_count" integer,
	"legacy_payment_count" integer,
	"legacy_reading_count" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rolled_back_at" timestamp with time zone,
	CONSTRAINT "legacy_comparison_period_valid" CHECK ("migration"."legacy_comparison"."period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "legacy_comparison_counts" CHECK (coalesce("migration"."legacy_comparison"."legacy_invoice_count", 0) >= 0 and coalesce("migration"."legacy_comparison"."legacy_payment_count", 0) >= 0 and coalesce("migration"."legacy_comparison"."legacy_reading_count", 0) >= 0 and coalesce("migration"."legacy_comparison"."legacy_units", 0) >= 0)
);
--> statement-breakpoint
ALTER TABLE "migration"."legacy_comparison" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "migration"."import_file" DROP CONSTRAINT "import_file_entity_valid";--> statement-breakpoint
ALTER TABLE "migration"."legacy_comparison" ADD CONSTRAINT "legacy_comparison_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration"."legacy_comparison" ADD CONSTRAINT "legacy_comparison_batch_fk" FOREIGN KEY ("organization_id","batch_id") REFERENCES "migration"."import_batch"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "legacy_comparison_live_unique" ON "migration"."legacy_comparison" USING btree ("organization_id","account_legacy_id","period") WHERE "migration"."legacy_comparison"."rolled_back_at" is null;--> statement-breakpoint
CREATE INDEX "legacy_comparison_period_idx" ON "migration"."legacy_comparison" USING btree ("organization_id","period");--> statement-breakpoint
ALTER TABLE "migration"."import_file" ADD CONSTRAINT "import_file_entity_valid" CHECK ("migration"."import_file"."entity" in ('hierarchy', 'categories', 'tariffs', 'charge_items', 'customers', 'contacts', 'accounts', 'service_points', 'meters', 'last_readings', 'opening_balances', 'reading_history', 'invoice_history', 'payment_history', 'adjustment_history', 'parallel_run_legacy'));--> statement-breakpoint
-- Custom (Phase 8 M6): the comparison figures are insert-only; a rollback may only stamp rolled_back_at, once.
REVOKE UPDATE, DELETE, TRUNCATE ON "migration"."legacy_comparison" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("rolled_back_at") ON "migration"."legacy_comparison" TO "flowless_app";--> statement-breakpoint
CREATE FUNCTION "migration"."guard_legacy_comparison"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.rolled_back_at IS NOT NULL THEN
    RAISE EXCEPTION 'a rolled back comparison row cannot change again' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "guard_legacy_comparison" BEFORE UPDATE ON "migration"."legacy_comparison"
FOR EACH ROW EXECUTE FUNCTION "migration"."guard_legacy_comparison"();--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration"."legacy_comparison" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("migration"."legacy_comparison"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("migration"."legacy_comparison"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);