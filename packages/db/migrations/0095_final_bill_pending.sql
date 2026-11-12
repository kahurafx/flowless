CREATE TABLE "billing"."final_bill_pending" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "billing"."final_bill_pending_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"organization_id" uuid NOT NULL,
	"pending_id" uuid NOT NULL,
	"event" text NOT NULL,
	"account_id" uuid NOT NULL,
	"service_point_id" uuid,
	"disconnection_event_id" uuid NOT NULL,
	"period" text NOT NULL,
	"dial" integer,
	"rollover" boolean DEFAULT false NOT NULL,
	"reading_id" uuid,
	"reason" text,
	"detail" text DEFAULT '' NOT NULL,
	"data" jsonb,
	"document_id" uuid,
	"exception_id" uuid,
	"occurred_at" timestamp with time zone,
	"actor_user_id" uuid,
	"source" text DEFAULT 'web' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "final_bill_pending_seq_unique" UNIQUE("seq"),
	CONSTRAINT "final_bill_pending_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "final_bill_pending_event_valid" CHECK ("billing"."final_bill_pending"."event" in ('pending', 'issued', 'skipped', 'superseded')),
	CONSTRAINT "final_bill_pending_reason_valid" CHECK ("billing"."final_bill_pending"."reason" is null or "billing"."final_bill_pending"."reason" in ('review_mode', 'reading_blocked', 'held_bill', 'no_dial', 'other')),
	CONSTRAINT "final_bill_pending_head_self" CHECK (("billing"."final_bill_pending"."event" = 'pending') = ("billing"."final_bill_pending"."pending_id" = "billing"."final_bill_pending"."id")),
	CONSTRAINT "final_bill_pending_reason_on_pending" CHECK (("billing"."final_bill_pending"."event" = 'pending') = ("billing"."final_bill_pending"."reason" is not null)),
	CONSTRAINT "final_bill_pending_period_valid" CHECK ("billing"."final_bill_pending"."period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "final_bill_pending_dial_valid" CHECK ("billing"."final_bill_pending"."dial" is null or "billing"."final_bill_pending"."dial" >= 0),
	CONSTRAINT "final_bill_pending_document_on_issued" CHECK (("billing"."final_bill_pending"."event" = 'issued') = ("billing"."final_bill_pending"."document_id" is not null)),
	CONSTRAINT "final_bill_pending_skipped_note" CHECK ("billing"."final_bill_pending"."event" <> 'skipped' or length(btrim("billing"."final_bill_pending"."detail")) > 0)
);
--> statement-breakpoint
ALTER TABLE "billing"."final_bill_pending" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "billing"."final_bill_pending" ADD CONSTRAINT "final_bill_pending_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."final_bill_pending" ADD CONSTRAINT "final_bill_pending_pending_fk" FOREIGN KEY ("organization_id","pending_id") REFERENCES "billing"."final_bill_pending"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "final_bill_pending_log_idx" ON "billing"."final_bill_pending" USING btree ("organization_id","pending_id","seq");--> statement-breakpoint
CREATE INDEX "final_bill_pending_account_idx" ON "billing"."final_bill_pending" USING btree ("organization_id","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "final_bill_pending_event_unique" ON "billing"."final_bill_pending" USING btree ("organization_id","disconnection_event_id") WHERE "billing"."final_bill_pending"."event" = 'pending';--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "billing"."final_bill_pending" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("billing"."final_bill_pending"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("billing"."final_bill_pending"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);