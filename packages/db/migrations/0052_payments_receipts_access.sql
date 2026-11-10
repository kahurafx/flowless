-- Custom: receipts are history (P-10); default privileges from 0050 already grant the app role the table.
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."payment_receipt" FROM "flowless_app";--> statement-breakpoint
REVOKE DELETE, TRUNCATE ON "payments"."receipt_counter" FROM "flowless_app";
