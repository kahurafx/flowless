CREATE TABLE "portal"."payment_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"payment_event_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_request_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "payment_request_key_unique" UNIQUE("organization_id","identity_id","idempotency_key"),
	CONSTRAINT "payment_request_amount_positive" CHECK ("portal"."payment_request"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "portal"."payment_request" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "portal"."payment_request" ADD CONSTRAINT "payment_request_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal"."payment_request" ADD CONSTRAINT "payment_request_identity_fk" FOREIGN KEY ("organization_id","identity_id") REFERENCES "portal"."customer_identity"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_request_identity_idx" ON "portal"."payment_request" USING btree ("organization_id","identity_id","created_at");--> statement-breakpoint
CREATE INDEX "payment_request_account_idx" ON "portal"."payment_request" USING btree ("organization_id","account_id","created_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."payment_request" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("portal"."payment_request"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("portal"."payment_request"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
-- A payment request is the record of what the portal asked Payments to start: insert and select only.
REVOKE UPDATE, DELETE, TRUNCATE ON "portal"."payment_request" FROM "flowless_app";
