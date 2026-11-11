import type { Transaction } from "@flowless/db";
import { account, accountHolder, customer, customerContact } from "@flowless/db/schema/accounts";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";

/*
 * Accounts' published reads for the customer portal (U-01, U-04). Every read that returns customer
 * data takes the viewer's customer ids and returns nothing of any other customer: the portal never
 * passes an id it got from the client. Fields are the minimum a customer sees. Read only.
 */

/**
 * The customers whose usable phone is `phone` (254-format digits). A placeholder never matches
 * (its `normalized` is null), so a number typed as 0700000000 links nobody. Customers, not accounts:
 * the same phone may belong to several customers.
 */
export async function customersByPhone(tx: Transaction, phone: string): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ customerId: customerContact.customerId })
    .from(customerContact)
    .where(and(eq(customerContact.channel, "phone"), eq(customerContact.isPlaceholder, false), isNotNull(customerContact.normalized), eq(customerContact.normalized, phone)));
  return rows.map((r) => r.customerId);
}

/** Whether a customer exists and has a usable (non-placeholder) phone: staff use it before issuing a claim code. */
export async function customerPhoneState(tx: Transaction, customerId: string): Promise<{ hasUsablePhone: boolean } | null> {
  const [c] = await tx.select({ id: customer.id }).from(customer).where(eq(customer.id, customerId));
  if (!c) return null;
  const phones = await tx
    .select({ id: customerContact.id })
    .from(customerContact)
    .where(and(eq(customerContact.customerId, customerId), eq(customerContact.channel, "phone"), eq(customerContact.isPlaceholder, false), isNotNull(customerContact.normalized)))
    .limit(1);
  return { hasUsablePhone: phones.length > 0 };
}

export interface PortalCustomer {
  id: string;
  name: string;
  type: string;
}

/** The customers among `customerIds`, name and type only. */
export async function portalCustomers(tx: Transaction, customerIds: readonly string[]): Promise<PortalCustomer[]> {
  if (customerIds.length === 0) return [];
  return tx
    .select({ id: customer.id, name: customer.name, type: customer.type })
    .from(customer)
    .where(inArray(customer.id, [...customerIds]))
    .orderBy(asc(customer.name), asc(customer.id));
}

export interface HeldPeriod {
  /** YYYY-MM-DD, the day the customer became the holder. */
  validFrom: string;
  /** The day the next holder took over (exclusive), or null while the customer still holds the account. */
  validTo: string | null;
}

export interface PortalAccount {
  accountId: string;
  number: string;
  /** Which of the viewer's customers held it. */
  customerId: string;
  commercialStatus: string;
  serviceStatus: string;
  /** True while the viewer's customer is the account's holder now. */
  current: boolean;
  /** The periods that customer held it (a customer can hold, lose and regain an account). */
  periods: HeldPeriod[];
  /**
   * True when that customer was the account's first holder. Nobody held the account before them, so what is dated
   * before their first period (a bill for the days before the account was opened, imported history) is theirs too.
   */
  firstHolder: boolean;
}

/**
 * The accounts the viewer's customers hold now or held before, with the periods they held them. After a
 * change of name the former holder still sees the account for their own period only, and the new holder
 * sees theirs: a period never covers the other holder's days (C-10). Other holders' identities are not
 * returned.
 */
export async function portalAccounts(tx: Transaction, customerIds: readonly string[]): Promise<PortalAccount[]> {
  if (customerIds.length === 0) return [];
  const mine = [...customerIds];
  const accountIds = await tx.selectDistinct({ accountId: accountHolder.accountId }).from(accountHolder).where(inArray(accountHolder.customerId, mine));
  if (accountIds.length === 0) return [];
  const ids = accountIds.map((r) => r.accountId);
  const holders = await tx
    .select({ accountId: accountHolder.accountId, customerId: accountHolder.customerId, validFrom: accountHolder.validFrom })
    .from(accountHolder)
    .where(inArray(accountHolder.accountId, ids))
    .orderBy(asc(accountHolder.accountId), asc(accountHolder.validFrom), asc(accountHolder.createdAt));
  const accounts = await tx
    .select({ id: account.id, number: account.number, customerId: account.customerId, commercialStatus: account.commercialStatus, serviceStatus: account.serviceStatus })
    .from(account)
    .where(inArray(account.id, ids))
    .orderBy(asc(account.number));
  const out: PortalAccount[] = [];
  for (const a of accounts) {
    const rows = holders.filter((h) => h.accountId === a.id);
    const byCustomer = new Map<string, HeldPeriod[]>();
    const first = rows[0]?.customerId;
    rows.forEach((h, i) => {
      if (!mine.includes(h.customerId)) return;
      const periods = byCustomer.get(h.customerId) ?? [];
      periods.push({ validFrom: h.validFrom, validTo: rows[i + 1]?.validFrom ?? null });
      byCustomer.set(h.customerId, periods);
    });
    for (const [customerId, periods] of byCustomer) {
      out.push({ accountId: a.id, number: a.number, customerId, commercialStatus: a.commercialStatus, serviceStatus: a.serviceStatus, current: a.customerId === customerId, periods, firstHolder: first === customerId });
    }
  }
  return out;
}

/** The periods in which any of the viewer's customers held one account; empty when none did (the check every portal bill, statement and reading read starts with). */
export async function heldPeriods(tx: Transaction, customerIds: readonly string[], accountId: string): Promise<HeldPeriod[]> {
  const found = (await portalAccounts(tx, customerIds)).filter((a) => a.accountId === accountId);
  return found.flatMap((a) => a.periods).sort((x, y) => x.validFrom.localeCompare(y.validFrom));
}
