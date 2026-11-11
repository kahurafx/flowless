CREATE TABLE "communications"."campaign_member" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"subject_ref" text,
	"label" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_member_unique" UNIQUE("organization_id","campaign_id","account_id","label")
);
--> statement-breakpoint
ALTER TABLE "communications"."campaign_member" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "communications"."reminder_fee" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"mode" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reminder_fee_message_unique" UNIQUE("organization_id","message_id"),
	CONSTRAINT "reminder_fee_amount_positive" CHECK ("communications"."reminder_fee"."amount" > 0),
	CONSTRAINT "reminder_fee_currency_valid" CHECK ("communications"."reminder_fee"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
ALTER TABLE "communications"."reminder_fee" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "communications"."campaign_member" ADD CONSTRAINT "campaign_member_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."campaign_member" ADD CONSTRAINT "campaign_member_campaign_fk" FOREIGN KEY ("organization_id","campaign_id") REFERENCES "communications"."campaign"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."reminder_fee" ADD CONSTRAINT "reminder_fee_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."reminder_fee" ADD CONSTRAINT "reminder_fee_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "communications"."message"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "campaign_member_list_idx" ON "communications"."campaign_member" USING btree ("organization_id","campaign_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."campaign_member" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."campaign_member"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."campaign_member"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."reminder_fee" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."reminder_fee"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."reminder_fee"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);