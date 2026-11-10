import type { Transaction } from "@flowless/db";
import { account, customer, customerContact } from "@flowless/db/schema/accounts";
import { parsePhone } from "@flowless/shared-types";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { callingCodeFor } from "./contact-values";

/*
 * Accounts' published reads for Payments (P-03): match a payment on an account number, and
 * find candidates by phone or name for staff to look at. Payments never reads the `accounts`
 * schema. A candidate is only ever shown; nothing here applies a payment.
 */

/** Account numbers are held trimmed and in upper case (C-02). */
export const normalizeAccountNumber = (raw: string) => raw.trim().toUpperCase();

export interface AccountRef {
  accountId: string;
  number: string;
  customerName: string;
}

/** The account with exactly this number (case and surrounding spaces ignored), or null. */
export async function accountByNumber(tx: Transaction, rawNumber: string): Promise<AccountRef | null> {
  const number = normalizeAccountNumber(rawNumber);
  if (number === "") return null;
  const [row] = await tx
    .select({ id: account.id, number: account.number, name: customer.name })
    .from(account)
    .innerJoin(customer, and(eq(customer.organizationId, account.organizationId), eq(customer.id, account.customerId)))
    .where(eq(account.number, number));
  return row ? { accountId: row.id, number: row.number, customerName: row.name } : null;
}

/** Numbers and customer names for some account ids, for a list that shows them. */
export async function accountRefsById(tx: Transaction, ids: readonly string[]): Promise<Map<string, AccountRef>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ id: account.id, number: account.number, name: customer.name })
    .from(account)
    .innerJoin(customer, and(eq(customer.organizationId, account.organizationId), eq(customer.id, account.customerId)))
    .where(inArray(account.id, [...ids]));
  return new Map(rows.map((r) => [r.id, { accountId: r.id, number: r.number, customerName: r.name }]));
}

export interface AccountCandidate extends AccountRef {
  /** Why it is offered: the payer's phone is one of the customer's, or the names are alike. */
  basis: "phone" | "name";
}

const CANDIDATE_LIMIT = 10;

/**
 * Accounts that might be the payer's, for staff display (P-03): the customer has the payer's
 * phone number (normalised to 254 format) or a name containing the payer's name. Never used to
 * apply a payment. At most 10 per basis.
 */
export async function accountCandidates(tx: Transaction, input: { phone?: string | null | undefined; name?: string | null | undefined }): Promise<AccountCandidate[]> {
  const out: AccountCandidate[] = [];
  const seen = new Set<string>();
  const phone = input.phone ? parsePhone(input.phone, await callingCodeFor(tx)) : null;
  if (phone?.kind === "valid") {
    const rows = await tx
      .select({ id: account.id, number: account.number, name: customer.name })
      .from(customerContact)
      .innerJoin(customer, and(eq(customer.organizationId, customerContact.organizationId), eq(customer.id, customerContact.customerId)))
      .innerJoin(account, and(eq(account.organizationId, customer.organizationId), eq(account.customerId, customer.id)))
      .where(and(eq(customerContact.channel, "phone"), eq(customerContact.normalized, phone.digits)))
      .orderBy(asc(account.number))
      .limit(CANDIDATE_LIMIT);
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push({ accountId: r.id, number: r.number, customerName: r.name, basis: "phone" });
    }
  }
  const name = input.name?.trim();
  if (name && name.length >= 3) {
    const pattern = `%${name.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    const rows = await tx
      .select({ id: account.id, number: account.number, name: customer.name })
      .from(customer)
      .innerJoin(account, and(eq(account.organizationId, customer.organizationId), eq(account.customerId, customer.id)))
      .where(sql`lower(${customer.name}) like ${pattern}`)
      .orderBy(asc(account.number))
      .limit(CANDIDATE_LIMIT);
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push({ accountId: r.id, number: r.number, customerName: r.name, basis: "name" });
    }
  }
  return out;
}
