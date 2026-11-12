CREATE SCHEMA "collections";
--> statement-breakpoint
CREATE TABLE "collections"."collection_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"as_of" date NOT NULL,
	"trigger" text NOT NULL,
	"actor_user_id" uuid,
	"summary" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_run_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "collection_run_trigger_valid" CHECK ("collections"."collection_run"."trigger" in ('schedule', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "collections"."collection_run" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "collections"."collection_task" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"stage_key" text NOT NULL,
	"stage_name" text NOT NULL,
	"action" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"assignee_user_id" uuid,
	"overdue_amount" bigint NOT NULL,
	"days_overdue" integer NOT NULL,
	"oldest_due_on" date NOT NULL,
	"includes_imported" boolean DEFAULT false NOT NULL,
	"run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "collection_task_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "collection_task_status_valid" CHECK ("collections"."collection_task"."status" in ('open', 'in_progress', 'done', 'cancelled')),
	CONSTRAINT "collection_task_action_valid" CHECK ("collections"."collection_task"."action" in ('reminder', 'final_notice', 'disconnection_list', 'collector_task')),
	CONSTRAINT "collection_task_amounts" CHECK ("collections"."collection_task"."overdue_amount" > 0 and "collections"."collection_task"."days_overdue" >= 0),
	CONSTRAINT "collection_task_closed" CHECK (("collections"."collection_task"."status" in ('done', 'cancelled')) = ("collections"."collection_task"."closed_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "collections"."collection_task" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "collections"."collection_task_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "collections"."collection_task_event_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"task_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"assignee_user_id" uuid,
	"outcome" text,
	"note" text,
	"actor_user_id" uuid,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_task_event_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "collection_task_event_kind_valid" CHECK ("collections"."collection_task_event"."kind" in ('created', 'assigned', 'started', 'noted', 'completed', 'cancelled')),
	CONSTRAINT "collection_task_event_outcome_valid" CHECK ("collections"."collection_task_event"."outcome" is null or "collections"."collection_task_event"."outcome" in ('paid', 'promised', 'unreachable', 'refused', 'disputed', 'no_action', 'cleared', 'superseded', 'other')),
	CONSTRAINT "collection_task_event_shape" CHECK ((case "collections"."collection_task_event"."kind"
        when 'created' then "collections"."collection_task_event"."from_status" is null and "collections"."collection_task_event"."to_status" = 'open'
        when 'assigned' then "collections"."collection_task_event"."from_status" in ('open', 'in_progress') and "collections"."collection_task_event"."to_status" = "collections"."collection_task_event"."from_status" and "collections"."collection_task_event"."assignee_user_id" is not null
        when 'started' then "collections"."collection_task_event"."from_status" = 'open' and "collections"."collection_task_event"."to_status" = 'in_progress'
        when 'noted' then "collections"."collection_task_event"."from_status" in ('open', 'in_progress') and "collections"."collection_task_event"."to_status" = "collections"."collection_task_event"."from_status" and "collections"."collection_task_event"."note" is not null
        when 'completed' then "collections"."collection_task_event"."from_status" in ('open', 'in_progress') and "collections"."collection_task_event"."to_status" = 'done' and "collections"."collection_task_event"."outcome" is not null
        when 'cancelled' then "collections"."collection_task_event"."from_status" in ('open', 'in_progress') and "collections"."collection_task_event"."to_status" = 'cancelled' and ("collections"."collection_task_event"."note" is not null or "collections"."collection_task_event"."outcome" is not null)
        else false end))
);
--> statement-breakpoint
ALTER TABLE "collections"."collection_task_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "collections"."commitment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"total" bigint NOT NULL,
	"currency" text NOT NULL,
	"starts_on" date NOT NULL,
	"note" text,
	"created_by_user_id" uuid,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commitment_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "commitment_total_positive" CHECK ("collections"."commitment"."total" > 0),
	CONSTRAINT "commitment_kind_present" CHECK (length(btrim("collections"."commitment"."kind")) > 0)
);
--> statement-breakpoint
ALTER TABLE "collections"."commitment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "collections"."commitment_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "collections"."commitment_event_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"commitment_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"installment_no" integer,
	"note" text,
	"actor_user_id" uuid,
	"source" text NOT NULL,
	"detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commitment_event_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "commitment_event_kind_valid" CHECK ("collections"."commitment_event"."kind" in ('created', 'defaulted', 'completed', 'cancelled')),
	CONSTRAINT "commitment_event_installment" CHECK (("collections"."commitment_event"."kind" = 'defaulted') = ("collections"."commitment_event"."installment_no" is not null)),
	CONSTRAINT "commitment_event_cancel_note" CHECK ("collections"."commitment_event"."kind" <> 'cancelled' or "collections"."commitment_event"."note" is not null)
);
--> statement-breakpoint
ALTER TABLE "collections"."commitment_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "collections"."commitment_installment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"commitment_id" uuid NOT NULL,
	"no" integer NOT NULL,
	"due_on" date NOT NULL,
	"amount" bigint NOT NULL,
	CONSTRAINT "commitment_installment_no_unique" UNIQUE("organization_id","commitment_id","no"),
	CONSTRAINT "commitment_installment_valid" CHECK ("collections"."commitment_installment"."no" >= 1 and "collections"."commitment_installment"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "collections"."commitment_installment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "collections"."collection_run" ADD CONSTRAINT "collection_run_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."collection_task" ADD CONSTRAINT "collection_task_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."collection_task" ADD CONSTRAINT "collection_task_run_fk" FOREIGN KEY ("organization_id","run_id") REFERENCES "collections"."collection_run"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."collection_task_event" ADD CONSTRAINT "collection_task_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."collection_task_event" ADD CONSTRAINT "collection_task_event_task_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "collections"."collection_task"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."commitment" ADD CONSTRAINT "commitment_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."commitment_event" ADD CONSTRAINT "commitment_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."commitment_event" ADD CONSTRAINT "commitment_event_commitment_fk" FOREIGN KEY ("organization_id","commitment_id") REFERENCES "collections"."commitment"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."commitment_installment" ADD CONSTRAINT "commitment_installment_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."commitment_installment" ADD CONSTRAINT "commitment_installment_commitment_fk" FOREIGN KEY ("organization_id","commitment_id") REFERENCES "collections"."commitment"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "collection_run_idx" ON "collections"."collection_run" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "collection_task_one_open" ON "collections"."collection_task" USING btree ("organization_id","account_id","stage_key") WHERE "collections"."collection_task"."status" in ('open', 'in_progress');--> statement-breakpoint
CREATE INDEX "collection_task_status_idx" ON "collections"."collection_task" USING btree ("organization_id","status","created_at");--> statement-breakpoint
CREATE INDEX "collection_task_account_idx" ON "collections"."collection_task" USING btree ("organization_id","account_id");--> statement-breakpoint
CREATE INDEX "collection_task_assignee_idx" ON "collections"."collection_task" USING btree ("organization_id","assignee_user_id") WHERE "collections"."collection_task"."assignee_user_id" is not null;--> statement-breakpoint
CREATE INDEX "collection_task_event_task_idx" ON "collections"."collection_task_event" USING btree ("organization_id","task_id","seq");--> statement-breakpoint
CREATE INDEX "commitment_account_idx" ON "collections"."commitment" USING btree ("organization_id","account_id");--> statement-breakpoint
CREATE INDEX "commitment_event_commitment_idx" ON "collections"."commitment_event" USING btree ("organization_id","commitment_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "commitment_event_created_once" ON "collections"."commitment_event" USING btree ("organization_id","commitment_id") WHERE "collections"."commitment_event"."kind" = 'created';--> statement-breakpoint
CREATE UNIQUE INDEX "commitment_event_terminal_once" ON "collections"."commitment_event" USING btree ("organization_id","commitment_id") WHERE "collections"."commitment_event"."kind" <> 'created';--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "collections"."collection_run" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("collections"."collection_run"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("collections"."collection_run"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "collections"."collection_task" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("collections"."collection_task"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("collections"."collection_task"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "collections"."collection_task_event" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("collections"."collection_task_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("collections"."collection_task_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "collections"."commitment" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("collections"."commitment"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("collections"."commitment"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "collections"."commitment_event" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("collections"."commitment_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("collections"."commitment_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "collections"."commitment_installment" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("collections"."commitment_installment"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("collections"."commitment_installment"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);