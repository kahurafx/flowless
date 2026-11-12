-- Custom: grants for material charging (I-05). The new item columns are working configuration; the charge
-- decision table is never deleted and only its outcome columns move.

GRANT UPDATE ("billable", "pricing_basis", "sale_price", "markup_bp") ON "inventory"."item" TO "flowless_app";--> statement-breakpoint

REVOKE UPDATE, DELETE, TRUNCATE ON "inventory"."material_charge" FROM "flowless_app";--> statement-breakpoint
GRANT UPDATE ("status", "reason_code", "detail", "account_id", "document_id", "reversal_document_id", "pricing_basis", "amount", "reversal_movement_id", "exception_id", "updated_at") ON "inventory"."material_charge" TO "flowless_app";
