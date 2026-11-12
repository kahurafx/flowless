CREATE TABLE "collections"."service_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"mode" text NOT NULL,
	"account_id" uuid NOT NULL,
	"task_id" uuid,
	"work_order_id" uuid,
	"work_order_code" text,
	"reason" text,
	"requested_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"result" text,
	"result_note" text,
	CONSTRAINT "service_request_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "service_request_kind_valid" CHECK ("collections"."service_request"."kind" in ('disconnection', 'reconnection')),
	CONSTRAINT "service_request_mode_valid" CHECK ("collections"."service_request"."mode" in ('work_order', 'office')),
	CONSTRAINT "service_request_result_valid" CHECK ("collections"."service_request"."result" is null or "collections"."service_request"."result" in ('executed', 'held', 'not_executed', 'cancelled')),
	CONSTRAINT "service_request_closed" CHECK (("collections"."service_request"."closed_at" is null) = ("collections"."service_request"."result" is null)),
	CONSTRAINT "service_request_work_order" CHECK (("collections"."service_request"."mode" = 'work_order') = ("collections"."service_request"."work_order_id" is not null)),
	CONSTRAINT "service_request_office_reason" CHECK ("collections"."service_request"."mode" <> 'office' or "collections"."service_request"."reason" is not null)
);
--> statement-breakpoint
ALTER TABLE "collections"."service_request" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "collections"."collection_task_event" DROP CONSTRAINT "collection_task_event_outcome_valid";--> statement-breakpoint
ALTER TABLE "collections"."service_request" ADD CONSTRAINT "service_request_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."service_request" ADD CONSTRAINT "service_request_task_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "collections"."collection_task"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "service_request_one_open" ON "collections"."service_request" USING btree ("organization_id","account_id","kind") WHERE "collections"."service_request"."closed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "service_request_work_order_once" ON "collections"."service_request" USING btree ("organization_id","work_order_id") WHERE "collections"."service_request"."work_order_id" is not null;--> statement-breakpoint
CREATE INDEX "service_request_task_idx" ON "collections"."service_request" USING btree ("organization_id","task_id") WHERE "collections"."service_request"."task_id" is not null;--> statement-breakpoint
CREATE INDEX "service_request_account_idx" ON "collections"."service_request" USING btree ("organization_id","account_id","created_at");--> statement-breakpoint
ALTER TABLE "collections"."collection_task_event" ADD CONSTRAINT "collection_task_event_outcome_valid" CHECK ("collections"."collection_task_event"."outcome" is null or "collections"."collection_task_event"."outcome" in ('paid', 'promised', 'unreachable', 'refused', 'disputed', 'no_action', 'cleared', 'superseded', 'disconnected', 'other'));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "collections"."service_request" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("collections"."service_request"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("collections"."service_request"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);