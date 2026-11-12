CREATE TABLE "collections"."dispute_case" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"account_id" uuid NOT NULL,
	"subject_key" text NOT NULL,
	"bill_document_id" uuid,
	"bill_number" text,
	"period" text,
	"summary" text NOT NULL,
	"origin" text NOT NULL,
	"complaint_id" uuid,
	"disagreement_id" uuid,
	"status" text DEFAULT 'open' NOT NULL,
	"outcome" text,
	"rebate_amount" bigint,
	"approval_id" uuid,
	"credit_document_id" uuid,
	"credit_number" text,
	"work_order_id" uuid,
	"work_order_code" text,
	"opened_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "dispute_case_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "dispute_case_reference_unique" UNIQUE("organization_id","reference"),
	CONSTRAINT "dispute_case_status_valid" CHECK ("collections"."dispute_case"."status" in ('open', 'pending_approval', 'approved', 'closed', 'cancelled')),
	CONSTRAINT "dispute_case_origin_valid" CHECK ("collections"."dispute_case"."origin" in ('staff', 'complaint', 'reading_disagreement')),
	CONSTRAINT "dispute_case_outcome_valid" CHECK ("collections"."dispute_case"."outcome" is null or "collections"."dispute_case"."outcome" in ('upheld', 'partly', 'rejected')),
	CONSTRAINT "dispute_case_closed" CHECK (("collections"."dispute_case"."closed_at" is null) = ("collections"."dispute_case"."status" in ('open', 'pending_approval', 'approved'))),
	CONSTRAINT "dispute_case_outcome_on_close" CHECK (("collections"."dispute_case"."status" = 'closed') = ("collections"."dispute_case"."outcome" is not null)),
	CONSTRAINT "dispute_case_rebate_nonnegative" CHECK ("collections"."dispute_case"."rebate_amount" is null or "collections"."dispute_case"."rebate_amount" >= 0),
	CONSTRAINT "dispute_case_subject" CHECK ("collections"."dispute_case"."subject_key" = case when "collections"."dispute_case"."bill_document_id" is not null then 'bill:' || "collections"."dispute_case"."bill_document_id"::text when "collections"."dispute_case"."period" is not null then 'period:' || "collections"."dispute_case"."period" else 'account' end)
);
--> statement-breakpoint
ALTER TABLE "collections"."dispute_case" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "collections"."dispute_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "collections"."dispute_event_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"dispute_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"note" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_user_id" uuid,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dispute_event_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "dispute_event_kind_valid" CHECK ("collections"."dispute_event"."kind" in ('opened', 'linked', 'noted', 'inspection_requested', 'finding_recorded', 'rebate_proposed', 'rebate_rejected', 'rebate_approved', 'rebate_failed', 'rebate_posted', 'closed', 'cancelled')),
	CONSTRAINT "dispute_event_shape" CHECK ((case "collections"."dispute_event"."kind"
        when 'opened' then "collections"."dispute_event"."from_status" is null and "collections"."dispute_event"."to_status" = 'open'
        when 'linked' then "collections"."dispute_event"."from_status" in ('open', 'pending_approval', 'approved') and "collections"."dispute_event"."to_status" = "collections"."dispute_event"."from_status"
        when 'noted' then "collections"."dispute_event"."from_status" in ('open', 'pending_approval', 'approved') and "collections"."dispute_event"."to_status" = "collections"."dispute_event"."from_status" and "collections"."dispute_event"."note" is not null
        when 'inspection_requested' then "collections"."dispute_event"."from_status" = 'open' and "collections"."dispute_event"."to_status" = 'open'
        when 'finding_recorded' then "collections"."dispute_event"."from_status" in ('open', 'pending_approval', 'approved') and "collections"."dispute_event"."to_status" = "collections"."dispute_event"."from_status"
        when 'rebate_proposed' then "collections"."dispute_event"."from_status" = 'open' and "collections"."dispute_event"."to_status" = 'pending_approval'
        when 'rebate_rejected' then "collections"."dispute_event"."from_status" = 'pending_approval' and "collections"."dispute_event"."to_status" = 'open'
        when 'rebate_approved' then "collections"."dispute_event"."from_status" = 'pending_approval' and "collections"."dispute_event"."to_status" = 'approved'
        when 'rebate_failed' then "collections"."dispute_event"."from_status" = 'approved' and "collections"."dispute_event"."to_status" = 'approved'
        when 'rebate_posted' then "collections"."dispute_event"."from_status" = 'approved' and "collections"."dispute_event"."to_status" = 'closed'
        when 'closed' then "collections"."dispute_event"."from_status" = 'open' and "collections"."dispute_event"."to_status" = 'closed'
        when 'cancelled' then "collections"."dispute_event"."from_status" = 'open' and "collections"."dispute_event"."to_status" = 'cancelled' and "collections"."dispute_event"."note" is not null
        else false end))
);
--> statement-breakpoint
ALTER TABLE "collections"."dispute_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "collections"."dispute_case" ADD CONSTRAINT "dispute_case_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."dispute_event" ADD CONSTRAINT "dispute_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections"."dispute_event" ADD CONSTRAINT "dispute_event_dispute_fk" FOREIGN KEY ("organization_id","dispute_id") REFERENCES "collections"."dispute_case"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dispute_case_one_open" ON "collections"."dispute_case" USING btree ("organization_id","account_id","subject_key") WHERE "collections"."dispute_case"."closed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "dispute_case_work_order_once" ON "collections"."dispute_case" USING btree ("organization_id","work_order_id") WHERE "collections"."dispute_case"."work_order_id" is not null;--> statement-breakpoint
CREATE INDEX "dispute_case_account_idx" ON "collections"."dispute_case" USING btree ("organization_id","account_id","created_at");--> statement-breakpoint
CREATE INDEX "dispute_event_dispute_idx" ON "collections"."dispute_event" USING btree ("organization_id","dispute_id","seq");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "collections"."dispute_case" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("collections"."dispute_case"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("collections"."dispute_case"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "collections"."dispute_event" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("collections"."dispute_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("collections"."dispute_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);