CREATE SCHEMA "inventory";
--> statement-breakpoint
CREATE TABLE "inventory"."item" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"tracking" text DEFAULT 'quantity' NOT NULL,
	"unit" text NOT NULL,
	"meter_model" boolean DEFAULT false NOT NULL,
	"reorder_level" numeric(18, 3),
	"owner_user_id" uuid,
	"charge_item_code" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "item_code_unique" UNIQUE("organization_id","code"),
	CONSTRAINT "item_code_present" CHECK (length(btrim("inventory"."item"."code")) > 0 and length(btrim("inventory"."item"."name")) > 0 and length(btrim("inventory"."item"."unit")) > 0),
	CONSTRAINT "item_kind_valid" CHECK ("inventory"."item"."kind" in ('consumable', 'fitting', 'tool')),
	CONSTRAINT "item_tracking_valid" CHECK ("inventory"."item"."tracking" in ('quantity', 'serial')),
	CONSTRAINT "item_meter_model_is_serial" CHECK (not "inventory"."item"."meter_model" or "inventory"."item"."tracking" = 'serial'),
	CONSTRAINT "item_reorder_level_valid" CHECK ("inventory"."item"."reorder_level" is null or "inventory"."item"."reorder_level" >= 0)
);
--> statement-breakpoint
ALTER TABLE "inventory"."item" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "inventory"."location" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"code" text,
	"name" text,
	"active" boolean DEFAULT true NOT NULL,
	"holder_kind" text,
	"holder_id" uuid,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "location_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "location_kind_valid" CHECK ("inventory"."location"."kind" in ('store', 'holder')),
	CONSTRAINT "location_shape" CHECK (("inventory"."location"."kind" = 'store' and "inventory"."location"."code" is not null and length(btrim("inventory"."location"."code")) > 0 and "inventory"."location"."name" is not null and length(btrim("inventory"."location"."name")) > 0 and "inventory"."location"."holder_kind" is null and "inventory"."location"."holder_id" is null)
        or ("inventory"."location"."kind" = 'holder' and "inventory"."location"."holder_kind" in ('crew', 'user') and "inventory"."location"."holder_id" is not null and "inventory"."location"."code" is null and "inventory"."location"."name" is null))
);
--> statement-breakpoint
ALTER TABLE "inventory"."location" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "inventory"."serial_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "inventory"."serial_event_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"serial_unit_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"to_location_id" uuid,
	"reference" text,
	"reason" text,
	"actor_user_id" uuid,
	"source" text NOT NULL,
	"fingerprint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "serial_event_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "serial_event_kind_valid" CHECK ("inventory"."serial_event"."kind" in ('register', 'transfer', 'issue', 'return', 'install', 'remove', 'retire')),
	CONSTRAINT "serial_event_status_valid" CHECK ("inventory"."serial_event"."to_status" in ('in_store', 'issued', 'installed', 'removed', 'retired') and ("inventory"."serial_event"."from_status" is null or "inventory"."serial_event"."from_status" in ('in_store', 'issued', 'installed', 'removed', 'retired'))),
	CONSTRAINT "serial_event_shape" CHECK ((case "inventory"."serial_event"."kind"
        when 'register' then "inventory"."serial_event"."from_status" is null and "inventory"."serial_event"."to_status" = 'in_store'
        when 'transfer' then "inventory"."serial_event"."from_status" = 'in_store' and "inventory"."serial_event"."to_status" = 'in_store'
        when 'issue' then "inventory"."serial_event"."from_status" = 'in_store' and "inventory"."serial_event"."to_status" = 'issued'
        when 'return' then "inventory"."serial_event"."from_status" in ('issued', 'removed') and "inventory"."serial_event"."to_status" = 'in_store'
        when 'install' then "inventory"."serial_event"."from_status" = 'issued' and "inventory"."serial_event"."to_status" = 'installed' and "inventory"."serial_event"."reference" is not null
        when 'remove' then "inventory"."serial_event"."from_status" = 'installed' and "inventory"."serial_event"."to_status" = 'removed'
        when 'retire' then "inventory"."serial_event"."from_status" in ('in_store', 'issued', 'removed') and "inventory"."serial_event"."to_status" = 'retired' and "inventory"."serial_event"."reason" is not null
        else false end)),
	CONSTRAINT "serial_event_place" CHECK (("inventory"."serial_event"."to_status" in ('in_store', 'issued', 'removed')) = ("inventory"."serial_event"."to_location_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "inventory"."serial_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "inventory"."serial_unit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"serial" text NOT NULL,
	"unit_cost" bigint,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "serial_unit_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "serial_unit_serial_unique" UNIQUE("organization_id","serial"),
	CONSTRAINT "serial_unit_serial_present" CHECK (length(btrim("inventory"."serial_unit"."serial")) > 0),
	CONSTRAINT "serial_unit_cost_valid" CHECK ("inventory"."serial_unit"."unit_cost" is null or "inventory"."serial_unit"."unit_cost" >= 0)
);
--> statement-breakpoint
ALTER TABLE "inventory"."serial_unit" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "inventory"."stock_movement" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "inventory"."stock_movement_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"item_id" uuid NOT NULL,
	"quantity" numeric(18, 3) NOT NULL,
	"unit_cost" bigint,
	"line_value" bigint NOT NULL,
	"from_location_id" uuid,
	"to_location_id" uuid,
	"reason" text,
	"work_order_id" uuid,
	"reverses_movement_id" uuid,
	"note" text,
	"actor_user_id" uuid,
	"source" text NOT NULL,
	"fingerprint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_movement_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "stock_movement_kind_valid" CHECK ("inventory"."stock_movement"."kind" in ('receipt', 'adjustment', 'transfer', 'issue', 'return', 'consumption', 'write_off', 'reversal')),
	CONSTRAINT "stock_movement_quantity_positive" CHECK ("inventory"."stock_movement"."quantity" > 0),
	CONSTRAINT "stock_movement_value_valid" CHECK ("inventory"."stock_movement"."line_value" >= 0 and ("inventory"."stock_movement"."unit_cost" is null or "inventory"."stock_movement"."unit_cost" >= 0)),
	CONSTRAINT "stock_movement_places_differ" CHECK ("inventory"."stock_movement"."from_location_id" is null or "inventory"."stock_movement"."from_location_id" is distinct from "inventory"."stock_movement"."to_location_id"),
	CONSTRAINT "stock_movement_shape" CHECK ((case "inventory"."stock_movement"."kind"
        when 'receipt' then "inventory"."stock_movement"."from_location_id" is null and "inventory"."stock_movement"."to_location_id" is not null and "inventory"."stock_movement"."unit_cost" is not null
        when 'adjustment' then ("inventory"."stock_movement"."from_location_id" is null) <> ("inventory"."stock_movement"."to_location_id" is null) and "inventory"."stock_movement"."reason" is not null
        when 'transfer' then "inventory"."stock_movement"."from_location_id" is not null and "inventory"."stock_movement"."to_location_id" is not null
        when 'issue' then "inventory"."stock_movement"."from_location_id" is not null and "inventory"."stock_movement"."to_location_id" is not null
        when 'return' then "inventory"."stock_movement"."from_location_id" is not null and "inventory"."stock_movement"."to_location_id" is not null
        when 'consumption' then "inventory"."stock_movement"."from_location_id" is not null and "inventory"."stock_movement"."to_location_id" is null
        when 'write_off' then "inventory"."stock_movement"."from_location_id" is not null and "inventory"."stock_movement"."to_location_id" is null and "inventory"."stock_movement"."reason" is not null
        when 'reversal' then "inventory"."stock_movement"."reverses_movement_id" is not null and "inventory"."stock_movement"."reason" is not null and ("inventory"."stock_movement"."from_location_id" is not null or "inventory"."stock_movement"."to_location_id" is not null)
        else false end)),
	CONSTRAINT "stock_movement_reversal_link" CHECK (("inventory"."stock_movement"."kind" = 'reversal') = ("inventory"."stock_movement"."reverses_movement_id" is not null)),
	CONSTRAINT "stock_movement_work_order_kinds" CHECK ("inventory"."stock_movement"."work_order_id" is null or "inventory"."stock_movement"."kind" in ('consumption', 'reversal', 'issue', 'return'))
);
--> statement-breakpoint
ALTER TABLE "inventory"."stock_movement" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "inventory"."item" ADD CONSTRAINT "item_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."location" ADD CONSTRAINT "location_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."serial_event" ADD CONSTRAINT "serial_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."serial_event" ADD CONSTRAINT "serial_event_unit_fk" FOREIGN KEY ("organization_id","serial_unit_id") REFERENCES "inventory"."serial_unit"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."serial_event" ADD CONSTRAINT "serial_event_location_fk" FOREIGN KEY ("organization_id","to_location_id") REFERENCES "inventory"."location"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."serial_unit" ADD CONSTRAINT "serial_unit_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."serial_unit" ADD CONSTRAINT "serial_unit_item_fk" FOREIGN KEY ("organization_id","item_id") REFERENCES "inventory"."item"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."stock_movement" ADD CONSTRAINT "stock_movement_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."stock_movement" ADD CONSTRAINT "stock_movement_item_fk" FOREIGN KEY ("organization_id","item_id") REFERENCES "inventory"."item"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."stock_movement" ADD CONSTRAINT "stock_movement_from_fk" FOREIGN KEY ("organization_id","from_location_id") REFERENCES "inventory"."location"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."stock_movement" ADD CONSTRAINT "stock_movement_to_fk" FOREIGN KEY ("organization_id","to_location_id") REFERENCES "inventory"."location"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."stock_movement" ADD CONSTRAINT "stock_movement_reverses_fk" FOREIGN KEY ("organization_id","reverses_movement_id") REFERENCES "inventory"."stock_movement"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "location_store_code_unique" ON "inventory"."location" USING btree ("organization_id","code") WHERE "inventory"."location"."kind" = 'store';--> statement-breakpoint
CREATE UNIQUE INDEX "location_holder_unique" ON "inventory"."location" USING btree ("organization_id","holder_kind","holder_id") WHERE "inventory"."location"."kind" = 'holder';--> statement-breakpoint
CREATE INDEX "serial_event_unit_idx" ON "inventory"."serial_event" USING btree ("organization_id","serial_unit_id","seq");--> statement-breakpoint
CREATE INDEX "serial_unit_item_idx" ON "inventory"."serial_unit" USING btree ("organization_id","item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_movement_reversed_once" ON "inventory"."stock_movement" USING btree ("organization_id","reverses_movement_id") WHERE "inventory"."stock_movement"."reverses_movement_id" is not null;--> statement-breakpoint
CREATE INDEX "stock_movement_item_idx" ON "inventory"."stock_movement" USING btree ("organization_id","item_id","seq");--> statement-breakpoint
CREATE INDEX "stock_movement_from_idx" ON "inventory"."stock_movement" USING btree ("organization_id","from_location_id");--> statement-breakpoint
CREATE INDEX "stock_movement_to_idx" ON "inventory"."stock_movement" USING btree ("organization_id","to_location_id");--> statement-breakpoint
CREATE INDEX "stock_movement_work_order_idx" ON "inventory"."stock_movement" USING btree ("organization_id","work_order_id") WHERE "inventory"."stock_movement"."work_order_id" is not null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inventory"."item" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("inventory"."item"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("inventory"."item"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inventory"."location" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("inventory"."location"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("inventory"."location"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inventory"."serial_event" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("inventory"."serial_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("inventory"."serial_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inventory"."serial_unit" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("inventory"."serial_unit"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("inventory"."serial_unit"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inventory"."stock_movement" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("inventory"."stock_movement"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("inventory"."stock_movement"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);