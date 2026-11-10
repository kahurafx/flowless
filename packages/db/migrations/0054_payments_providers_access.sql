-- Custom: provider credentials (P-11) and the callback inbox (NF-20) are history. The app role (default
-- privileges from 0050 already grant the table rights) may only insert and select.
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."provider_credential" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."callback_inbox" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "payments"."callback_result" FROM "flowless_app";
