import { customer, customerContact } from "@flowless/db/schema/accounts";
import { CONTACT_CHANNELS, CONTACT_KINDS, CUSTOMER_TYPES } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { eq, inArray, sql } from "drizzle-orm";
import { defineImportLoader, type CommitResult, type EntityLoader } from "../../kernel/import-loader-registry";
import { RowReader } from "../../kernel/import-values";
import { isForeignKeyViolation } from "../../kernel/pg-errors";
import { accountsLoader, servicePointsLoader } from "./import-accounts";
import { callingCodeFor, contactFields } from "./contact-values";
import { insertContact, promoteNextPrimary } from "./contacts";
import { createCustomer, Language } from "./customers";

/*
 * Import loaders for Accounts (C-01; Q-03, Q-05, Q-07): `customers` and `contacts`. Customers go through
 * `createCustomer` and contacts through `insertContact`, the code the screens use, so normalisation, the
 * placeholder flag and "one primary real contact per customer and channel" are enforced the same way. Customers
 * have no `source` column; the import's provenance is the audit source `import` and the legacy map.
 *
 * Rollback removes the customers and contacts the batch made. Customers are never deleted otherwise (no DELETE
 * for the app role); migration 0071 lets the delete through only inside an import rollback, which turns on the
 * transaction setting `flowless.import_rollback` for the delete. A customer that accounts, applications or
 * contacts from elsewhere still reference is reported as blocked.
 */

const message = (error: unknown) => (error instanceof TRPCError ? error.message : error instanceof Error ? error.message : String(error));

export const customersLoader = defineImportLoader({
  entity: "customers",
  module: "accounts",
  columns: [
    { key: "customer_type", label: "Customer type", required: false, description: "person (default) or organization.", example: "person" },
    { key: "name", label: "Name", required: true, example: "Wanjiru Kamau" },
    { key: "national_id", label: "National ID", required: false, description: "People only. Spaces, dots and dashes are ignored.", example: "23456789" },
    { key: "registration_number", label: "Registration number", required: false, description: "Organizations only.", example: "CPR/2015/12345" },
    { key: "language", label: "Language", required: false, description: "A language code such as en or sw.", example: "sw" },
    { key: "notes", label: "Notes", required: false, example: "" },
  ],
  validate(row) {
    const r = new RowReader(row);
    const type = r.choice("customer_type", CUSTOMER_TYPES, { fallback: "person" });
    const name = r.text("name", { required: true, max: 200 });
    const nationalId = r.text("national_id", { max: 40 });
    const registrationNumber = r.text("registration_number", { max: 40 });
    const language = r.text("language");
    const notes = r.text("notes", { max: 4000 });
    if (type === "organization" && nationalId) r.fail("national_id", "An organization has a registration number, not a national id");
    if (type === "person" && registrationNumber) r.fail("registration_number", "A person has a national id, not a registration number");
    if (language && !Language.safeParse(language).success) r.fail("language", `language "${language}" is not a code such as en, sw or en-KE`);
    return r.done({ type, name, nationalId, registrationNumber, language, notes });
  },
  async commit(tx, rows, ctx) {
    const out: CommitResult[] = [];
    for (const row of rows) {
      const m = row.mapped as { type: (typeof CUSTOMER_TYPES)[number]; name: string; nationalId: string | null; registrationNumber: string | null; language: string | null; notes: string | null };
      try {
        const id = await tx.transaction(async (nested) => {
          const created = await createCustomer(
            { ...ctx.env, tx: nested },
            { type: m.type, name: m.name, nationalId: m.nationalId ?? undefined, registrationNumber: m.registrationNumber ?? undefined, language: m.language ?? undefined, notes: m.notes ?? undefined, contacts: [] },
          );
          return created.id;
        });
        out.push({ legacyId: row.legacyId, flowlessId: id });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    const blocked: { legacyId: string; reason: string }[] = [];
    await tx.execute(sql`select set_config('flowless.import_rollback', 'on', true)`);
    try {
      for (const item of items) {
        const [before] = await tx.select().from(customer).where(eq(customer.id, item.flowlessId));
        if (!before) continue;
        try {
          await tx.transaction(async (nested) => {
            await nested.delete(customer).where(eq(customer.id, item.flowlessId));
          });
          await ctx.env.audit({ action: "accounts.customer_remove", subjectType: "customer", subjectId: item.flowlessId, before: { type: before.type, name: before.name }, reason: "Import rolled back" });
        } catch (error) {
          if (!isForeignKeyViolation(error)) throw error;
          blocked.push({ legacyId: item.legacyId, reason: "accounts, applications or contacts that were not part of this import still use this customer" });
        }
      }
    } finally {
      await tx.execute(sql`select set_config('flowless.import_rollback', 'off', true)`);
    }
    return { blocked };
  },
}) satisfies EntityLoader;

export const contactsLoader = defineImportLoader({
  entity: "contacts",
  module: "accounts",
  columns: [
    { key: "customer_legacy_id", label: "Customer legacy ID", required: true, description: "The customer this contact belongs to (in this file's customers or imported before).", example: "C-0001" },
    { key: "channel", label: "Channel", required: false, description: "phone (default) or email.", example: "phone" },
    { key: "value", label: "Value", required: true, description: "A phone number (0712 345 678, +254712345678, 254712345678) or an email. Placeholder numbers such as 254000000000 are kept and flagged, and never become primary.", example: "0712345678" },
    { key: "kind", label: "Kind", required: false, description: `One of: ${CONTACT_KINDS.join(", ")} (default personal).`, example: "personal" },
    { key: "is_primary", label: "Primary", required: false, description: "yes or no. The first real contact of a channel becomes primary anyway; choosing another primary demotes the old one.", example: "yes" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const customerRef = r.text("customer_legacy_id", { required: true });
    const channel = r.choice("channel", CONTACT_CHANNELS, { fallback: "phone" });
    const value = r.text("value", { required: true, max: 200 });
    const kind = r.choice("kind", CONTACT_KINDS, { fallback: "personal" });
    const primary = r.yesNo("is_primary") ?? false;
    if (customerRef && !(await ctx.exists("customers", customerRef))) r.fail("customer_legacy_id", `Customer "${customerRef}" is not in this file and was not imported before`);
    let placeholder = false;
    if (channel && value) {
      try {
        const fields = contactFields(channel, value, await callingCodeFor(ctx.tx));
        placeholder = fields.isPlaceholder;
        if (placeholder && primary) r.fail("is_primary", "A placeholder number cannot be the primary phone");
      } catch (error) {
        r.fail("value", message(error));
      }
    }
    return r.done({ customer: customerRef, channel, value, kind, primary, placeholder });
  },
  async commit(tx, rows, ctx) {
    const code = await callingCodeFor(tx);
    const out: CommitResult[] = [];
    for (const row of rows) {
      const m = row.mapped as { customer: string; channel: (typeof CONTACT_CHANNELS)[number]; value: string; kind: (typeof CONTACT_KINDS)[number]; primary: boolean };
      try {
        const customerId = await ctx.resolve("customers", m.customer);
        if (!customerId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Customer "${m.customer}" has not been created` });
        const created = await tx.transaction(async (nested) => {
          const contact = await insertContact(nested, {
            organizationId: ctx.organizationId,
            userId: ctx.actorUserId,
            customerId,
            channel: m.channel,
            kind: m.kind,
            fields: contactFields(m.channel, m.value, code),
            isPrimary: m.primary,
          });
          await ctx.env.audit({
            action: "accounts.contact_add",
            subjectType: "customer",
            subjectId: customerId,
            after: { contactId: contact.id, channel: contact.channel, kind: contact.kind, value: contact.value, isPlaceholder: contact.isPlaceholder, isPrimary: contact.isPrimary },
          });
          return contact;
        });
        out.push({ legacyId: row.legacyId, flowlessId: created.id });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    const rows = await tx.select().from(customerContact).where(inArray(customerContact.id, items.map((i) => i.flowlessId)));
    for (const c of rows) {
      await tx.delete(customerContact).where(eq(customerContact.id, c.id));
      await promoteNextPrimary(tx, c.customerId, c.channel);
      await ctx.env.audit({ action: "accounts.contact_remove", subjectType: "customer", subjectId: c.customerId, before: { contactId: c.id, channel: c.channel, value: c.value, isPlaceholder: c.isPlaceholder }, reason: "Import rolled back" });
    }
    return { blocked: [] };
  },
}) satisfies EntityLoader;

export const accountsImportLoaders = [customersLoader, contactsLoader, accountsLoader, servicePointsLoader] as const;
