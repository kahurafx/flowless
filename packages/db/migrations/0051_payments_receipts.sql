CREATE TABLE "payments"."payment_receipt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"payment_event_id" uuid NOT NULL,
	"number" text NOT NULL,
	"sequence" bigint NOT NULL,
	"account_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"issued_by_user_id" uuid,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_receipt_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "payment_receipt_payment_unique" UNIQUE("organization_id","payment_event_id"),
	CONSTRAINT "payment_receipt_number_unique" UNIQUE("organization_id","number"),
	CONSTRAINT "payment_receipt_sequence_unique" UNIQUE("organization_id","sequence"),
	CONSTRAINT "payment_receipt_amount_positive" CHECK ("payments"."payment_receipt"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "payments"."payment_receipt" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments"."receipt_counter" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"next_value" bigint NOT NULL,
	CONSTRAINT "receipt_counter_positive" CHECK ("payments"."receipt_counter"."next_value" >= 1)
);
--> statement-breakpoint
ALTER TABLE "payments"."receipt_counter" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payments"."payment_receipt" ADD CONSTRAINT "payment_receipt_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."payment_receipt" ADD CONSTRAINT "payment_receipt_event_fk" FOREIGN KEY ("organization_id","payment_event_id") REFERENCES "payments"."payment_event"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments"."receipt_counter" ADD CONSTRAINT "receipt_counter_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."payment_receipt" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."payment_receipt"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."payment_receipt"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"."receipt_counter" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("payments"."receipt_counter"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("payments"."receipt_counter"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);