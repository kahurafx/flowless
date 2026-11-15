CREATE TABLE "nrw"."loss_component" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"balance_run_id" uuid NOT NULL,
	"code" text NOT NULL,
	"category" text NOT NULL,
	"volume" numeric(20, 3),
	"status" text NOT NULL,
	"source" text NOT NULL,
	"detail" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loss_component_run_code_unique" UNIQUE("organization_id","balance_run_id","code"),
	CONSTRAINT "loss_component_code_valid" CHECK ("nrw"."loss_component"."code" in ('unauthorised_consumption', 'meter_inaccuracy', 'data_handling', 'unbilled_metered', 'real_losses')),
	CONSTRAINT "loss_component_category_valid" CHECK ("nrw"."loss_component"."category" in ('apparent', 'real')),
	CONSTRAINT "loss_component_status_valid" CHECK ("nrw"."loss_component"."status" in ('measured', 'estimated', 'assumed', 'unavailable')),
	CONSTRAINT "loss_component_volume_matches_status" CHECK (("nrw"."loss_component"."status" = 'unavailable') = ("nrw"."loss_component"."volume" is null)),
	CONSTRAINT "loss_component_volume_sign" CHECK ("nrw"."loss_component"."volume" is null or "nrw"."loss_component"."volume" >= 0 or "nrw"."loss_component"."category" = 'real')
);
--> statement-breakpoint
ALTER TABLE "nrw"."loss_component" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "nrw"."loss_component" ADD CONSTRAINT "loss_component_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nrw"."loss_component" ADD CONSTRAINT "loss_component_run_fk" FOREIGN KEY ("organization_id","balance_run_id") REFERENCES "nrw"."balance_run"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "loss_component_run_idx" ON "nrw"."loss_component" USING btree ("organization_id","balance_run_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "nrw"."loss_component" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("nrw"."loss_component"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("nrw"."loss_component"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);