CREATE TABLE "billing"."legacy_variance" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"amount" bigint NOT NULL,
	"computed_before" bigint NOT NULL,
	"legacy_closing" bigint NOT NULL,
	"cutover_date" date NOT NULL,
	"reason" text NOT NULL,
	"accepted_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legacy_variance_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "legacy_variance_currency_valid" CHECK ("billing"."legacy_variance"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "legacy_variance_nonzero" CHECK ("billing"."legacy_variance"."amount" <> 0),
	CONSTRAINT "legacy_variance_adds_up" CHECK ("billing"."legacy_variance"."computed_before" + "billing"."legacy_variance"."amount" = "billing"."legacy_variance"."legacy_closing"),
	CONSTRAINT "legacy_variance_reason_present" CHECK (length(btrim("billing"."legacy_variance"."reason")) > 0)
);
--> statement-breakpoint
ALTER TABLE "billing"."legacy_variance" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "migration"."account_signoff" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"batch_id" uuid,
	"status" text NOT NULL,
	"computed_closing" bigint NOT NULL,
	"legacy_closing" bigint NOT NULL,
	"signed_off_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_signoff_status_valid" CHECK ("migration"."account_signoff"."status" in ('reconciled', 'variance_accepted'))
);
--> statement-breakpoint
ALTER TABLE "migration"."account_signoff" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "billing"."ledger_transaction" DROP CONSTRAINT "ledger_transaction_type_valid";--> statement-breakpoint
ALTER TABLE "billing"."legacy_variance" ADD CONSTRAINT "legacy_variance_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."legacy_variance" ADD CONSTRAINT "legacy_variance_transaction_fk" FOREIGN KEY ("organization_id","transaction_id") REFERENCES "billing"."ledger_transaction"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration"."account_signoff" ADD CONSTRAINT "account_signoff_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "legacy_variance_account_idx" ON "billing"."legacy_variance" USING btree ("organization_id","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "account_signoff_account_unique" ON "migration"."account_signoff" USING btree ("organization_id","account_id");--> statement-breakpoint
ALTER TABLE "billing"."ledger_transaction" ADD CONSTRAINT "ledger_transaction_type_valid" CHECK ("billing"."ledger_transaction"."entry_type" in ('charge', 'payment', 'adjustment', 'credit', 'deposit', 'write_off', 'transfer', 'reversal', 'opening_balance', 'legacy_variance'));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "billing"."legacy_variance" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("billing"."legacy_variance"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("billing"."legacy_variance"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration"."account_signoff" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("migration"."account_signoff"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("migration"."account_signoff"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);
--> statement-breakpoint
-- Custom (Phase 8 M5): accepted variances and go-live sign-offs are append-only.
REVOKE UPDATE, DELETE, TRUNCATE ON "billing"."legacy_variance" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "migration"."account_signoff" FROM "flowless_app";
