CREATE TABLE "kernel"."member_phone" (
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"phone" text NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_phone_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "kernel"."member_phone" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "communications"."message" ADD COLUMN "recipient_user_id" uuid;--> statement-breakpoint
ALTER TABLE "kernel"."member_phone" ADD CONSTRAINT "member_phone_member_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "auth"."member"("organization_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "kernel"."member_phone" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("kernel"."member_phone"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("kernel"."member_phone"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);