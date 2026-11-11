import type { Transaction } from "@flowless/db";
import { account, customer } from "@flowless/db/schema/accounts";
import { and, eq, inArray } from "drizzle-orm";
import { contactsOf, usableEmail, usablePhone } from "./contact-values";

/*
 * Accounts' published read for Communications (N-01, N-04, N-06): who to message about an account.
 * Phone and email are the customer's usable ones (a placeholder is no phone, C-01); either is null
 * when there is none. Read only.
 */
export interface AccountContact {
  accountId: string;
  number: string;
  customerName: string;
  phone: string | null;
  email: string | null;
}

export async function accountContacts(tx: Transaction, accountIds: readonly string[]): Promise<Map<string, AccountContact>> {
  if (accountIds.length === 0) return new Map();
  const rows = await tx
    .select({ id: account.id, number: account.number, customerId: account.customerId, name: customer.name })
    .from(account)
    .innerJoin(customer, and(eq(customer.organizationId, account.organizationId), eq(customer.id, account.customerId)))
    .where(inArray(account.id, [...accountIds]));
  const contacts = await contactsOf(tx, [...new Set(rows.map((r) => r.customerId))]);
  return new Map(
    rows.map((r) => {
      const own = contacts.filter((c) => c.customerId === r.customerId);
      return [r.id, { accountId: r.id, number: r.number, customerName: r.name, phone: usablePhone(own), email: usableEmail(own) }];
    }),
  );
}
