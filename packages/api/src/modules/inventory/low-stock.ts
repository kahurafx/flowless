import { withTenant, type Database, type Transaction } from "@flowless/db";
import { item } from "@flowless/db/schema/inventory";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { sql } from "drizzle-orm";
import type { ActionEnv } from "../../kernel/action-env";
import { openDedupeKeys, raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { systemEnv } from "../../kernel/action-env";
import { lowStock } from "./events";
import { formatQuantity, parseQuantity } from "./quantity";
import { listPositions } from "./store";

/*
 * Reorder levels (I-01, NF-24). An item with a reorder level whose stock in stores is at or below it has
 * one open LOW_STOCK exception (owner: the item's owner, dedupe `low_stock:<item id>`), raised once and
 * resolved by itself when stock rises above the level, the level is removed or the item is deactivated.
 * Stock held by crews and people is not counted: it is not on the shelf to issue. The check runs inline
 * after every movement of an item (so the exception is as fresh as the stock) and as a worker sweep
 * (`sweepLowStock`) that also catches a changed level and anything an earlier run missed.
 */

const PREFIX = "low_stock:";
export const lowStockKey = (itemId: string) => `${PREFIX}${itemId}`;

export interface LowStockResult {
  raised: number;
  resolved: number;
}

/** Re-evaluates these items (or, with none given, every item with a level and every open exception). */
export async function syncLowStock(env: ActionEnv, itemIds?: readonly string[]): Promise<LowStockResult> {
  const { tx, organizationId } = env;
  const open = await openDedupeKeys(tx, PREFIX);
  const wanted = itemIds ? new Set(itemIds) : null;
  const rows = await tx
    .select()
    .from(item)
    .where(wanted ? inArray(item.id, [...wanted]) : and(isNotNull(item.reorderLevel), eq(item.active, true)));
  const onHand = new Map<string, bigint>();
  for (const line of await listPositions(tx, { locationKind: "store", itemIds: rows.map((r) => r.id) })) onHand.set(line.itemId, (onHand.get(line.itemId) ?? 0n) + line.quantity);

  let raised = 0;
  let resolved = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    seen.add(row.id);
    const key = lowStockKey(row.id);
    const have = onHand.get(row.id) ?? 0n;
    const low = row.active && row.reorderLevel != null && have <= parseQuantity(row.reorderLevel);
    if (low && row.reorderLevel != null) {
      const alreadyOpen = open.has(key);
      await raiseException(tx, organizationId, {
        type: "LOW_STOCK",
        source: "inventory",
        title: `Low stock: ${row.code} ${row.name}`,
        detail: `${formatQuantity(have)} ${row.unit} in stores, at or below the reorder level of ${row.reorderLevel}. Reorder or move stock in.`,
        subject: { kind: "item", ref: row.code },
        ownerUserId: row.ownerUserId,
        dedupeKey: key,
      });
      if (!alreadyOpen) {
        raised += 1;
        await env.publish(lowStock, { itemId: row.id, itemCode: row.code, onHand: formatQuantity(have), reorderLevel: row.reorderLevel });
      }
    } else if (open.has(key)) {
      await resolveByDedupeKey(tx, key, "Stock is above the reorder level again, or the level was removed");
      resolved += 1;
    }
  }
  // A full run also resolves exceptions of items no longer in the set (level removed, deactivated).
  if (!wanted) {
    for (const key of open) {
      if (!seen.has(key.slice(PREFIX.length))) {
        await resolveByDedupeKey(tx, key, "The item no longer has a reorder level, or is inactive");
        resolved += 1;
      }
    }
  }
  return { raised, resolved };
}

/**
 * The worker's pass (once a minute beside the other sweeps): every organization licensed for Inventory
 * that has a level set or an open exception is re-evaluated inside its own tenant. Safe to run again.
 * Returns how many exceptions it raised.
 */
export async function sweepLowStock(db: Database, { batch = 50 }: { batch?: number } = {}): Promise<number> {
  let raised = 0;
  let after: string | null = null;
  for (;;) {
    const orgs: { organization_id: string }[] = await db.execute(sql`select * from inventory.low_stock_organizations(${after}::uuid, ${batch})`);
    for (const { organization_id: organizationId } of orgs) {
      raised += await withTenant(db, organizationId, async (tx: Transaction) => (await syncLowStock(systemEnv(tx, organizationId))).raised);
    }
    if (orgs.length < batch) return raised;
    after = orgs[orgs.length - 1]!.organization_id;
  }
}
