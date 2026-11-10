CREATE TABLE "billing"."payment_allocation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"payment_event_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"document_id" uuid,
	"currency" text NOT NULL,
	"amount" bigint NOT NULL,
	"reverses_allocation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_allocation_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "payment_allocation_currency_valid" CHECK ("billing"."payment_allocation"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "payment_allocation_kind_valid" CHECK ("billing"."payment_allocation"."kind" in ('invoice', 'arrears', 'credit')),
	CONSTRAINT "payment_allocation_amount_positive" CHECK ("billing"."payment_allocation"."amount" > 0),
	CONSTRAINT "payment_allocation_document_kind" CHECK (coalesce(("billing"."payment_allocation"."kind" = 'invoice') = ("billing"."payment_allocation"."document_id" is not null), false))
);
--> statement-breakpoint
ALTER TABLE "billing"."payment_allocation" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "billing"."payment_allocation" ADD CONSTRAINT "payment_allocation_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."payment_allocation" ADD CONSTRAINT "payment_allocation_transaction_fk" FOREIGN KEY ("organization_id","transaction_id") REFERENCES "billing"."ledger_transaction"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."payment_allocation" ADD CONSTRAINT "payment_allocation_document_fk" FOREIGN KEY ("organization_id","document_id") REFERENCES "billing"."document"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."payment_allocation" ADD CONSTRAINT "payment_allocation_reverses_fk" FOREIGN KEY ("organization_id","reverses_allocation_id") REFERENCES "billing"."payment_allocation"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_allocation_reverses_unique" ON "billing"."payment_allocation" USING btree ("organization_id","reverses_allocation_id") WHERE "billing"."payment_allocation"."reverses_allocation_id" is not null;--> statement-breakpoint
CREATE INDEX "payment_allocation_event_idx" ON "billing"."payment_allocation" USING btree ("organization_id","payment_event_id");--> statement-breakpoint
CREATE INDEX "payment_allocation_document_idx" ON "billing"."payment_allocation" USING btree ("organization_id","document_id") WHERE "billing"."payment_allocation"."document_id" is not null;--> statement-breakpoint
CREATE INDEX "payment_allocation_account_idx" ON "billing"."payment_allocation" USING btree ("organization_id","account_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "billing"."payment_allocation" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("billing"."payment_allocation"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("billing"."payment_allocation"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);