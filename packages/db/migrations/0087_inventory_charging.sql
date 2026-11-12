CREATE TABLE "inventory"."material_charge" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"movement_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"work_order_id" uuid,
	"status" text NOT NULL,
	"reason_code" text,
	"detail" text,
	"account_id" uuid,
	"document_id" uuid,
	"reversal_document_id" uuid,
	"quantity" numeric(18, 3) NOT NULL,
	"pricing_basis" text,
	"amount" bigint,
	"reversal_movement_id" uuid,
	"exception_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "material_charge_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "material_charge_status_valid" CHECK ("inventory"."material_charge"."status" in ('charged', 'skipped', 'failed', 'reversed')),
	CONSTRAINT "material_charge_pricing_basis_valid" CHECK ("inventory"."material_charge"."pricing_basis" is null or "inventory"."material_charge"."pricing_basis" in ('sale_price', 'cost_plus', 'charge_item_price')),
	CONSTRAINT "material_charge_charged_has_document" CHECK ("inventory"."material_charge"."status" <> 'charged' or "inventory"."material_charge"."document_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "inventory"."material_charge" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "inventory"."item" ADD COLUMN "billable" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory"."item" ADD COLUMN "pricing_basis" text;--> statement-breakpoint
ALTER TABLE "inventory"."item" ADD COLUMN "sale_price" bigint;--> statement-breakpoint
ALTER TABLE "inventory"."item" ADD COLUMN "markup_bp" integer;--> statement-breakpoint
ALTER TABLE "inventory"."material_charge" ADD CONSTRAINT "material_charge_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."material_charge" ADD CONSTRAINT "material_charge_movement_fk" FOREIGN KEY ("organization_id","movement_id") REFERENCES "inventory"."stock_movement"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."material_charge" ADD CONSTRAINT "material_charge_item_fk" FOREIGN KEY ("organization_id","item_id") REFERENCES "inventory"."item"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "material_charge_movement_unique" ON "inventory"."material_charge" USING btree ("organization_id","movement_id");--> statement-breakpoint
CREATE INDEX "material_charge_work_order_idx" ON "inventory"."material_charge" USING btree ("organization_id","work_order_id");--> statement-breakpoint
CREATE INDEX "material_charge_status_idx" ON "inventory"."material_charge" USING btree ("organization_id","status","created_at");--> statement-breakpoint
ALTER TABLE "inventory"."item" ADD CONSTRAINT "item_pricing_basis_valid" CHECK ("inventory"."item"."pricing_basis" is null or "inventory"."item"."pricing_basis" in ('sale_price', 'cost_plus', 'charge_item_price'));--> statement-breakpoint
ALTER TABLE "inventory"."item" ADD CONSTRAINT "item_price_nonnegative" CHECK (("inventory"."item"."sale_price" is null or "inventory"."item"."sale_price" >= 0) and ("inventory"."item"."markup_bp" is null or "inventory"."item"."markup_bp" between 0 and 100000));--> statement-breakpoint
ALTER TABLE "inventory"."item" ADD CONSTRAINT "item_billable_shape" CHECK (not "inventory"."item"."billable" or ("inventory"."item"."pricing_basis" is not null and "inventory"."item"."charge_item_code" is not null and (case "inventory"."item"."pricing_basis" when 'sale_price' then "inventory"."item"."sale_price" is not null when 'cost_plus' then "inventory"."item"."markup_bp" is not null else true end)));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inventory"."material_charge" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("inventory"."material_charge"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("inventory"."material_charge"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);