CREATE SCHEMA "payments";
--> statement-breakpoint
CREATE TABLE "payments"."payment_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"provider_reference" text NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"account_reference" text,
	"payer_phone" text,
	"payer_name" text,
	"application_id" uuid,
	"payload" jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"duplicate_of_event_id" uuid,
	CONSTRAINT "payment_event_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "payment_event_channel_valid" CHECK ("payments"."payment_event"."channel" in ('mpesa_c2b', 'mpesa_stk', 'bank', 'card', 'cash', 'cheque', 'bulk')),
	CONSTRAINT "payment_event_amount_positive" CHECK ("payments"."payment_event"."amount" > 0),
	CONSTRAINT "payment_event_currency_valid" CHECK ("payments"."payment_event"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "payment_event_reference_present" CHECK (length(btrim("payments"."payment_event"."provider_reference")) > 0 and "payments"."payment_event"."provider_reference" = btrim("payments"."payment_event"."provider_reference")),
	CONSTRAINT "payment_event_duplicate_not_self" CHECK ("payments"."payment_event"."duplicate_of_event_id" is distinct from "payments"."payment_event"."id")
);
--> statement-breakpoint
ALTER TABLE "payments"."payment_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."payment_transition" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"payment_event_id" uuid NOT NULL,
	"step" integer NOT NULL,
	"from_state" text,
	"to_state" text NOT NULL,
	"account_id" uuid,
	"transaction_id" uuid,
	"reason" text DEFAULT '' NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_user_id" uuid,
	"source" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_transition_step_unique" UNIQUE("organization_id","payment_event_id","step"),
	CONSTRAINT "payment_transition_step_positive" CHECK ("payments"."payment_transition"."step" >= 1),
	CONSTRAINT "payment_transition_first_has_no_from" CHECK (("payments"."payment_transition"."step" = 1) = ("payments"."payment_transition"."from_state" is null)),
	CONSTRAINT "payment_transition_from_valid" CHECK ("payments"."payment_transition"."from_state" is null or "payments"."payment_transition"."from_state" in ('initiated', 'pending', 'received', 'matched', 'unmatched', 'allocated', 'reconciled', 'failed', 'reversed', 'duplicate')),
	CONSTRAINT "payment_transition_to_valid" CHECK ("payments"."payment_transition"."to_state" in ('initiated', 'pending', 'received', 'matched', 'unmatched', 'allocated', 'reconciled', 'failed', 'reversed', 'duplicate')),
	CONSTRAINT "payment_transition_source_valid" CHECK ("payments"."payment_transition"."source" in ('web', 'mobile', 'api', 'import', 'system', 'support')),
	CONSTRAINT "payment_transition_allocated_has_transaction" CHECK ("payments"."payment_transition"."to_state" <> 'allocated' or "payments"."payment_transition"."transaction_id" is not null),
	CONSTRAINT "payment_transition_matched_has_account" CHECK ("payments"."payment_transition"."to_state" not in ('matched', 'allocated') or "payments"."payment_transition"."account_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "payments"."payment_transition" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payments"."payment_event" ADD CONSTRAINT "payment_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."payment_event" ADD CONSTRAINT "payment_event_duplicate_of_fk" FOREIGN KEY ("organization_id","duplicate_of_event_id") REFERENCES "payments"."payment_event"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."payment_transition" ADD CONSTRAINT "payment_transition_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."payment_transition" ADD CONSTRAINT "payment_transition_event_fk" FOREIGN KEY ("organization_id","payment_event_id") REFERENCES "payments"."payment_event"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_event_reference_unique" ON "payments"."payment_event" USING btree ("organization_id","channel","provider_reference") WHERE "payments"."payment_event"."duplicate_of_event_id" is null;--> statement-breakpoint
CREATE INDEX "payment_event_reference_idx" ON "payments"."payment_event" USING btree ("organization_id","channel","provider_reference");--> statement-breakpoint
CREATE INDEX "payment_event_queue_idx" ON "payments"."payment_event" USING btree ("organization_id","occurred_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "payment_transition_state_idx" ON "payments"."payment_transition" USING btree ("organization_id","to_state","occurred_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "payment_transition_account_idx" ON "payments"."payment_transition" USING btree ("organization_id","account_id") WHERE "payments"."payment_transition"."account_id" is not null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."payment_event" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."payment_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."payment_event"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."payment_transition" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."payment_transition"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."payment_transition"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);