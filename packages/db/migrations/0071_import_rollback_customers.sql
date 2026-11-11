-- Custom: a customer can be deleted only while rolling back the import that created it (Q-02).
-- Customers are otherwise never deleted (0027_accounts_access.sql): their history is the audit log.
-- The delete is allowed for flowless_app, but a trigger refuses it unless the transaction says it is an
-- import rollback (`flowless.import_rollback` = 'on', set with set_config(..., true) by the Accounts loader).
-- A customer with accounts cannot go either way: accounts.account has a foreign key to it.

GRANT DELETE ON "accounts"."customer" TO "flowless_app";--> statement-breakpoint

CREATE FUNCTION "accounts"."guard_customer_delete"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('flowless.import_rollback', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'A customer is never deleted, except by rolling back the import that created it'
      USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END;
$$;--> statement-breakpoint

CREATE TRIGGER "customer_guard_delete"
BEFORE DELETE ON "accounts"."customer"
FOR EACH ROW EXECUTE FUNCTION "accounts"."guard_customer_delete"();
--> statement-breakpoint

-- Charge items joined the import entities (Q-03).
ALTER TABLE "migration"."import_file" DROP CONSTRAINT "import_file_entity_valid";--> statement-breakpoint
ALTER TABLE "migration"."import_file" ADD CONSTRAINT "import_file_entity_valid" CHECK ("migration"."import_file"."entity" in ('hierarchy', 'categories', 'tariffs', 'charge_items', 'customers', 'contacts', 'accounts', 'service_points', 'meters', 'last_readings', 'opening_balances', 'reading_history', 'invoice_history', 'payment_history', 'adjustment_history'));
