CREATE TABLE "collections"."write_off_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"actor_user_id" uuid,
	"note" text,
	"detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "write_off_event_kind_valid" CHECK ("collections"."write_off_event"."kind" in ('requested', 'approved', 'rejected', 'cancelled', 'posted', 'post_failed'))
);
--> statement-breakpoint
ALTER TABLE "collections"."write_off_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "collections"."write_off_request" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"account_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"reason_code" text NOT NULL,
	"note" text NOT NULL,
	"task_id" uuid,
	"approval_id" uuid NOT NULL,
	"requested_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "write_off_request_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "write_off_request_kind_valid" CHECK ("collections"."write_off_request"."kind" in ('write_off', 'penalty_waiver')),
	CONSTRAINT "write_off_request_amount_positive" CHECK ("collections"."write_off_request"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "collections"."write_off_request" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "collections"."write_off_event" ADD CONSTRAINT "write_off_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."write_off_event" ADD CONSTRAINT "write_off_event_request_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "collections"."write_off_request"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."write_off_request" ADD CONSTRAINT "write_off_request_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."write_off_request" ADD CONSTRAINT "write_off_request_task_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "collections"."collection_task"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "write_off_event_one_decision" ON "collections"."write_off_event" USING btree ("organization_id","request_id") WHERE "collections"."write_off_event"."kind" in ('approved', 'rejected', 'cancelled');--> statement-breakpoint
CREATE UNIQUE INDEX "write_off_event_one_requested" ON "collections"."write_off_event" USING btree ("organization_id","request_id") WHERE "collections"."write_off_event"."kind" = 'requested';--> statement-breakpoint
CREATE UNIQUE INDEX "write_off_event_one_posted" ON "collections"."write_off_event" USING btree ("organization_id","request_id") WHERE "collections"."write_off_event"."kind" = 'posted';--> statement-breakpoint
CREATE INDEX "write_off_event_request_idx" ON "collections"."write_off_event" USING btree ("organization_id","request_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "write_off_request_approval_once" ON "collections"."write_off_request" USING btree ("organization_id","approval_id");--> statement-breakpoint
CREATE INDEX "write_off_request_account_idx" ON "collections"."write_off_request" USING btree ("organization_id","account_id","created_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "collections"."write_off_event" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("collections"."write_off_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("collections"."write_off_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "collections"."write_off_request" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("collections"."write_off_request"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("collections"."write_off_request"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);