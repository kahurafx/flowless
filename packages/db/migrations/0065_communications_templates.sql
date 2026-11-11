CREATE TABLE "communications"."template_version" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"template_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"subject" text,
	"body" text NOT NULL,
	"purpose" text NOT NULL,
	"active" boolean NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "template_version_unique" UNIQUE("organization_id","template_id","version"),
	CONSTRAINT "template_version_positive" CHECK ("communications"."template_version"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "communications"."template_version" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "communications"."template" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "communications"."template_version" ADD CONSTRAINT "template_version_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."template" ADD CONSTRAINT "template_organization_id_id_unique" UNIQUE("organization_id","id");--> statement-breakpoint
ALTER TABLE "communications"."template_version" ADD CONSTRAINT "template_version_template_fk" FOREIGN KEY ("organization_id","template_id") REFERENCES "communications"."template"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communications"."template" ADD CONSTRAINT "template_version_positive" CHECK ("communications"."template"."version" >= 1);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "communications"."template_version" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("communications"."template_version"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("communications"."template_version"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);