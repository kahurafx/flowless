CREATE TABLE "metering"."disagreement_step" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "metering"."disagreement_step_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"organization_id" uuid NOT NULL,
	"disagreement_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"actor_user_id" uuid,
	"result_reading_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "disagreement_step_kind_valid" CHECK ("metering"."disagreement_step"."kind" in ('reread_requested', 'confirmed_staff', 'accepted_customer')),
	CONSTRAINT "disagreement_step_reason_present" CHECK (length(btrim("metering"."disagreement_step"."reason")) > 0)
);
--> statement-breakpoint
ALTER TABLE "metering"."disagreement_step" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "metering"."reading_disagreement" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"customer_reading_id" uuid NOT NULL,
	"staff_reading_id" uuid NOT NULL,
	"meter_id" uuid NOT NULL,
	"account_id" uuid,
	"reason" text NOT NULL,
	"origin" text NOT NULL,
	"priority" text NOT NULL,
	"bill_id" uuid,
	"evidence" jsonb NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reading_disagreement_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "reading_disagreement_reference_unique" UNIQUE("organization_id","reference"),
	CONSTRAINT "reading_disagreement_customer_reading_unique" UNIQUE("organization_id","customer_reading_id"),
	CONSTRAINT "reading_disagreement_reason_valid" CHECK ("metering"."reading_disagreement"."reason" in ('lower', 'excess', 'customer_dispute')),
	CONSTRAINT "reading_disagreement_origin_valid" CHECK ("metering"."reading_disagreement"."origin" in ('detected', 'bill_dispute')),
	CONSTRAINT "reading_disagreement_priority_valid" CHECK ("metering"."reading_disagreement"."priority" in ('high', 'normal'))
);
--> statement-breakpoint
ALTER TABLE "metering"."reading_disagreement" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "portal"."complaint" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"identity_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"account_id" uuid,
	"category" text NOT NULL,
	"body" text NOT NULL,
	"fingerprint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "complaint_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "complaint_reference_unique" UNIQUE("organization_id","reference"),
	CONSTRAINT "complaint_body_present" CHECK (length(btrim("portal"."complaint"."body")) > 0)
);
--> statement-breakpoint
ALTER TABLE "portal"."complaint" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "portal"."complaint_event" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "portal"."complaint_event_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"organization_id" uuid NOT NULL,
	"complaint_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_ref" uuid,
	"status" text,
	"assignee_user_id" uuid,
	"body" text DEFAULT '' NOT NULL,
	"visible_to_customer" boolean DEFAULT true NOT NULL,
	"file_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"link_kind" text,
	"link_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "complaint_event_kind_valid" CHECK ("portal"."complaint_event"."kind" in ('created', 'note', 'assigned', 'status', 'response', 'linked')),
	CONSTRAINT "complaint_event_actor_valid" CHECK ("portal"."complaint_event"."actor_kind" in ('customer', 'staff', 'system')),
	CONSTRAINT "complaint_event_status_valid" CHECK (("portal"."complaint_event"."kind" = 'status') = ("portal"."complaint_event"."status" is not null) and ("portal"."complaint_event"."status" is null or "portal"."complaint_event"."status" in ('open', 'in_progress', 'resolved', 'closed'))),
	CONSTRAINT "complaint_event_assigned_has_user" CHECK ("portal"."complaint_event"."kind" <> 'assigned' or "portal"."complaint_event"."assignee_user_id" is not null),
	CONSTRAINT "complaint_event_link_pair" CHECK (("portal"."complaint_event"."link_kind" is null) = ("portal"."complaint_event"."link_ref" is null) and ("portal"."complaint_event"."kind" = 'linked') = ("portal"."complaint_event"."link_kind" is not null))
);
--> statement-breakpoint
ALTER TABLE "portal"."complaint_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "portal"."reading_submission" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"reading_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reading_submission_reading_unique" UNIQUE("organization_id","reading_id")
);
--> statement-breakpoint
ALTER TABLE "portal"."reading_submission" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "metering"."disagreement_step" ADD CONSTRAINT "disagreement_step_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."disagreement_step" ADD CONSTRAINT "disagreement_step_disagreement_fk" FOREIGN KEY ("organization_id","disagreement_id") REFERENCES "metering"."reading_disagreement"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."reading_disagreement" ADD CONSTRAINT "reading_disagreement_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."reading_disagreement" ADD CONSTRAINT "reading_disagreement_customer_fk" FOREIGN KEY ("organization_id","customer_reading_id") REFERENCES "metering"."reading"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."reading_disagreement" ADD CONSTRAINT "reading_disagreement_staff_fk" FOREIGN KEY ("organization_id","staff_reading_id") REFERENCES "metering"."reading"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."complaint" ADD CONSTRAINT "complaint_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."complaint" ADD CONSTRAINT "complaint_identity_fk" FOREIGN KEY ("organization_id","identity_id") REFERENCES "portal"."customer_identity"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."complaint_event" ADD CONSTRAINT "complaint_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."complaint_event" ADD CONSTRAINT "complaint_event_complaint_fk" FOREIGN KEY ("organization_id","complaint_id") REFERENCES "portal"."complaint"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."reading_submission" ADD CONSTRAINT "reading_submission_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."reading_submission" ADD CONSTRAINT "reading_submission_identity_fk" FOREIGN KEY ("organization_id","identity_id") REFERENCES "portal"."customer_identity"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "disagreement_step_final_unique" ON "metering"."disagreement_step" USING btree ("organization_id","disagreement_id") WHERE "metering"."disagreement_step"."kind" in ('confirmed_staff', 'accepted_customer');--> statement-breakpoint
CREATE INDEX "disagreement_step_case_idx" ON "metering"."disagreement_step" USING btree ("organization_id","disagreement_id","seq");--> statement-breakpoint
CREATE INDEX "reading_disagreement_account_idx" ON "metering"."reading_disagreement" USING btree ("organization_id","account_id","opened_at");--> statement-breakpoint
CREATE INDEX "complaint_identity_idx" ON "portal"."complaint" USING btree ("organization_id","identity_id","created_at");--> statement-breakpoint
CREATE INDEX "complaint_account_idx" ON "portal"."complaint" USING btree ("organization_id","account_id");--> statement-breakpoint
CREATE INDEX "complaint_event_complaint_idx" ON "portal"."complaint_event" USING btree ("organization_id","complaint_id","seq");--> statement-breakpoint
CREATE INDEX "reading_submission_identity_idx" ON "portal"."reading_submission" USING btree ("organization_id","identity_id","created_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "metering"."disagreement_step" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("metering"."disagreement_step"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("metering"."disagreement_step"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "metering"."reading_disagreement" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("metering"."reading_disagreement"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("metering"."reading_disagreement"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."complaint" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("portal"."complaint"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("portal"."complaint"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."complaint_event" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("portal"."complaint_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("portal"."complaint_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."reading_submission" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("portal"."reading_submission"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("portal"."reading_submission"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
-- Cases, steps, submissions, complaints and their timelines are records of what happened: insert and select only.
REVOKE UPDATE, DELETE, TRUNCATE ON "metering"."reading_disagreement" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "metering"."disagreement_step" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "portal"."reading_submission" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "portal"."complaint" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "portal"."complaint_event" FROM "flowless_app";
