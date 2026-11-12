import type { Transaction } from "@flowless/db";
import { account, servicePoint } from "@flowless/db/schema/accounts";
import { and, asc, ne, sql } from "drizzle-orm";
import { inIds } from "../../kernel/report-builder";

/**
 * Where an account belongs, for another module's grouping (D-06 debtor ageing): its Tariffs category (opaque) and the
 * zone of its first service point still in use (the oldest by id; null when it has none or none in a zone). Read only;
 * the ids go in as one JSON parameter, so the list may be long.
 */
export interface AccountPlacement {
  accountId: string;
  categoryId: string | null;
  zoneId: string | null;
}

export async function accountPlacements(tx: Transaction, accountIds: readonly string[]): Promise<Map<string, AccountPlacement>> {
  const out = new Map<string, AccountPlacement>();
  if (accountIds.length === 0) return out;
  const accounts = await tx.select({ id: account.id, categoryId: account.categoryId }).from(account).where(inIds(sql`${account.id}`, accountIds));
  for (const a of accounts) out.set(a.id, { accountId: a.id, categoryId: a.categoryId, zoneId: null });
  const points = await tx
    .select({ accountId: servicePoint.accountId, zoneId: servicePoint.zoneId })
    .from(servicePoint)
    .where(and(inIds(sql`${servicePoint.accountId}`, accountIds), ne(servicePoint.connectionStatus, "DECOMMISSIONED")))
    .orderBy(asc(servicePoint.id));
  for (const p of points) {
    const placement = out.get(p.accountId);
    if (placement && placement.zoneId === null && p.zoneId) placement.zoneId = p.zoneId;
  }
  return out;
}
