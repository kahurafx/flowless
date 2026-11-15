CREATE SCHEMA "nrw";
--> statement-breakpoint
CREATE TABLE "nrw"."balance_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"dma_id" uuid NOT NULL,
	"window_from" date NOT NULL,
	"window_to" date NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"computed_by_user_id" uuid,
	"trigger" text NOT NULL,
	"inputs_hash" text NOT NULL,
	"engine_version" integer NOT NULL,
	"system_input_inlet" numeric(20, 3) NOT NULL,
	"system_input_outlet" numeric(20, 3) NOT NULL,
	"net_input" numeric(20, 3) NOT NULL,
	"billed_metered_actual" numeric(20, 3) NOT NULL,
	"billed_estimated" numeric(20, 3) NOT NULL,
	"billed_assumed" numeric(20, 3) NOT NULL,
	"billed_authorised_total" numeric(20, 3) NOT NULL,
	"nrw_volume" numeric(20, 3),
	"nrw_percent" numeric(12, 4),
	"coverage_share" numeric(7, 4),
	"accounts_total" integer NOT NULL,
	"accounts_with_actual_span" integer NOT NULL,
	"accounts_assumed" integer NOT NULL,
	"status" text NOT NULL,
	"flags" jsonb NOT NULL,
	"inputs" jsonb NOT NULL,
	CONSTRAINT "balance_run_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "balance_run_inputs_unique" UNIQUE("organization_id","dma_id","window_from","window_to","inputs_hash"),
	CONSTRAINT "balance_run_status_valid" CHECK ("nrw"."balance_run"."status" in ('ok', 'low_coverage', 'incomplete', 'negative')),
	CONSTRAINT "balance_run_trigger_valid" CHECK ("nrw"."balance_run"."trigger" in ('manual', 'schedule')),
	CONSTRAINT "balance_run_window_valid" CHECK ("nrw"."balance_run"."window_to" >= "nrw"."balance_run"."window_from"),
	CONSTRAINT "balance_run_volumes_valid" CHECK ("nrw"."balance_run"."system_input_inlet" >= 0 and "nrw"."balance_run"."system_input_outlet" >= 0 and "nrw"."balance_run"."billed_metered_actual" >= 0 and "nrw"."balance_run"."billed_estimated" >= 0 and "nrw"."balance_run"."billed_assumed" >= 0),
	CONSTRAINT "balance_run_percent_needs_volume" CHECK ("nrw"."balance_run"."nrw_percent" is null or "nrw"."balance_run"."nrw_volume" is not null),
	CONSTRAINT "balance_run_coverage_valid" CHECK ("nrw"."balance_run"."coverage_share" is null or "nrw"."balance_run"."coverage_share" between 0 and 1)
);
--> statement-breakpoint
ALTER TABLE "nrw"."balance_run" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "nrw"."balance_run" ADD CONSTRAINT "balance_run_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nrw"."balance_run" ADD CONSTRAINT "balance_run_dma_fk" FOREIGN KEY ("organization_id","dma_id") REFERENCES "kernel"."area"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "balance_run_dma_idx" ON "nrw"."balance_run" USING btree ("organization_id","dma_id","window_to","computed_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "nrw"."balance_run" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("nrw"."balance_run"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("nrw"."balance_run"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);