-- Custom: write-off requests and their log (D-05) are append-only (NF-22): a mistake is a later event, never an edit.
-- The default privileges of 0086 granted the tables to flowless_app.
REVOKE UPDATE, DELETE, TRUNCATE ON "collections"."write_off_request" FROM "flowless_app";--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "collections"."write_off_event" FROM "flowless_app";
