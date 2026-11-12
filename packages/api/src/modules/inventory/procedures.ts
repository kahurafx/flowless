import { moduleProcedure } from "../../trpc";

/**
 * The Inventory procedures (K-04, NF-03): the module's licence first, then the permission.
 * - `read` (`inventory:read`): items, stores, balances, custody, movements, valuation.
 * - `issue` (`inventory:issue`): issue to a holder, return, consume.
 * - `manage` (`inventory:manage`): items, stores, receipts, adjustments, transfers, write-offs,
 *   reversals, serial registration and retirement, the low-stock check.
 */
export const inventoryProcedures = {
  read: moduleProcedure("inventory", "inventory:read"),
  issue: moduleProcedure("inventory", "inventory:read", "inventory:issue"),
  manage: moduleProcedure("inventory", "inventory:read", "inventory:manage"),
};
