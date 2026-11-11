CREATE TABLE "billing"."legacy_adjustment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"document_id" uuid,
	"adjustment_type" text NOT NULL,
	"reason" text,
	"reason_source" text NOT NULL,
	"currency" text NOT NULL,
	"amount" bigint NOT NULL,
	"effective_on" date NOT NULL,
	"legacy_id" text NOT NULL,
	"batch_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legacy_adjustment_currency_valid" CHECK ("billing"."legacy_adjustment"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "legacy_adjustment_type_valid" CHECK ("billing"."legacy_adjustment"."adjustment_type" in ('credit_note', 'debit_note', 'write_off', 'rebate', 'other')),
	CONSTRAINT "legacy_adjustment_reason_source_valid" CHECK ("billing"."legacy_adjustment"."reason_source" in ('stated', 'inferred', 'unknown')),
	CONSTRAINT "legacy_adjustment_reason_marker" CHECK (("billing"."legacy_adjustment"."reason_source" = 'unknown') = ("billing"."legacy_adjustment"."reason" is null))
);
--> statement-breakpoint
ALTER TABLE "billing"."legacy_adjustment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "billing"."legacy_balance" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"transaction_id" uuid,
	"currency" text NOT NULL,
	"amount" bigint NOT NULL,
	"opening_date" date NOT NULL,
	"cutover_date" date NOT NULL,
	"legacy_closing" bigint,
	"legacy_id" text NOT NULL,
	"batch_id" uuid NOT NULL,
	"reverses_balance_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_user_id" uuid,
	CONSTRAINT "legacy_balance_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "legacy_balance_currency_valid" CHECK ("billing"."legacy_balance"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "legacy_balance_dates" CHECK ("billing"."legacy_balance"."opening_date" <= "billing"."legacy_balance"."cutover_date"),
	CONSTRAINT "legacy_balance_posted" CHECK (("billing"."legacy_balance"."amount" = 0) = ("billing"."legacy_balance"."transaction_id" is null))
);
--> statement-breakpoint
ALTER TABLE "billing"."legacy_balance" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "billing"."document_line" DROP CONSTRAINT "document_line_cites_tariff_version";--> statement-breakpoint
ALTER TABLE "billing"."document_line" DROP CONSTRAINT "document_line_cites_charge_amount";--> statement-breakpoint
ALTER TABLE "billing"."ledger_entry" DROP CONSTRAINT "ledger_entry_account_valid";--> statement-breakpoint
ALTER TABLE "billing"."ledger_transaction" DROP CONSTRAINT "ledger_transaction_type_valid";--> statement-breakpoint
ALTER TABLE "billing"."document_line" ADD COLUMN "legacy" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."legacy_adjustment" ADD CONSTRAINT "legacy_adjustment_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."legacy_adjustment" ADD CONSTRAINT "legacy_adjustment_transaction_fk" FOREIGN KEY ("organization_id","transaction_id") REFERENCES "billing"."ledger_transaction"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."legacy_balance" ADD CONSTRAINT "legacy_balance_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."legacy_balance" ADD CONSTRAINT "legacy_balance_reverses_fk" FOREIGN KEY ("organization_id","reverses_balance_id") REFERENCES "billing"."legacy_balance"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."legacy_balance" ADD CONSTRAINT "legacy_balance_transaction_fk" FOREIGN KEY ("organization_id","transaction_id") REFERENCES "billing"."ledger_transaction"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "legacy_adjustment_account_idx" ON "billing"."legacy_adjustment" USING btree ("organization_id","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "legacy_balance_reverses_unique" ON "billing"."legacy_balance" USING btree ("organization_id","reverses_balance_id") WHERE "billing"."legacy_balance"."reverses_balance_id" is not null;--> statement-breakpoint
CREATE INDEX "legacy_balance_account_idx" ON "billing"."legacy_balance" USING btree ("organization_id","account_id");--> statement-breakpoint
ALTER TABLE "billing"."document_line" ADD CONSTRAINT "document_line_cites_tariff_version" CHECK ("billing"."document_line"."legacy" or coalesce("billing"."document_line"."line_type" not in ('consumption', 'true_up') or "billing"."document_line"."tariff_version_id" is not null, false));--> statement-breakpoint
ALTER TABLE "billing"."document_line" ADD CONSTRAINT "document_line_cites_charge_amount" CHECK ("billing"."document_line"."legacy" or coalesce("billing"."document_line"."line_type" not in ('standing', 'charge', 'fee', 'penalty', 'deposit') or "billing"."document_line"."charge_item_amount_id" is not null, false));--> statement-breakpoint
ALTER TABLE "billing"."ledger_entry" ADD CONSTRAINT "ledger_entry_account_valid" CHECK ("billing"."ledger_entry"."ledger_account" in ('receivable', 'revenue', 'deposit_liability', 'customer_credit', 'cash_clearing', 'write_off_expense', 'transfer_clearing', 'suspense', 'opening_clearing'));--> statement-breakpoint
ALTER TABLE "billing"."ledger_transaction" ADD CONSTRAINT "ledger_transaction_type_valid" CHECK ("billing"."ledger_transaction"."entry_type" in ('charge', 'payment', 'adjustment', 'credit', 'deposit', 'write_off', 'transfer', 'reversal', 'opening_balance'));--> statement-breakpoint
-- Custom (Phase 8 M4): imported opening balances and typed legacy adjustments are append-only like the ledger.
REVOKE UPDATE, DELETE, TRUNCATE ON "billing"."legacy_balance" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "billing"."legacy_adjustment" FROM "flowless_app";--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "billing"."legacy_adjustment" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("billing"."legacy_adjustment"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("billing"."legacy_adjustment"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "billing"."legacy_balance" AS PERMISSIVE FOR ALL TO "flowless_app" USING ("billing"."legacy_balance"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid) WITH CHECK ("billing"."legacy_balance"."organization_id" = nullif(current_setting('app.organization_id', true), '')::uuid);