import type { Transaction } from "@flowless/db";
import { item, location } from "@flowless/db/schema/inventory";
import { ITEM_KINDS, ITEM_TRACKING } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, ilike, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { isUniqueViolation } from "../../kernel/pg-errors";
import { likeEscape, plain, tidy } from "../../kernel/text";
import { syncLowStock } from "./low-stock";
import { formatQuantity, parseQuantity } from "./quantity";
import { getItem, getLocation, listPositions, type ItemRow } from "./store";

/*
 * Items and stores (I-01): configuration with audited changes. An item's code, kind, tracking and unit are
 * fixed once created (the database grants no UPDATE on them), so a quantity always means what it meant.
 */

const nonEmpty = (max: number) => z.string().transform(tidy).pipe(z.string().min(1).max(max));
const level = z.string().trim().regex(/^\d{1,15}(\.\d{1,3})?$/, "A level with at most three decimal places");

export const itemCreateInput = z.object({
  code: nonEmpty(40),
  name: nonEmpty(120),
  kind: z.enum(ITEM_KINDS),
  tracking: z.enum(ITEM_TRACKING).default("quantity"),
  /** Unit of measure as people say it: each, m, kg, bag, drum. */
  unit: nonEmpty(20),
  meterModel: z.boolean().default(false),
  reorderLevel: level.nullable().default(null),
  ownerUserId: z.uuid().nullable().default(null),
  /** The Tariffs charge item code a unit consumed on a job is charged under (I-05, Phase 10 N3). */
  chargeItemCode: nonEmpty(40).nullable().default(null),
});

export const itemUpdateInput = z.object({
  id: z.uuid(),
  name: nonEmpty(120).optional(),
  meterModel: z.boolean().optional(),
  reorderLevel: level.nullable().optional(),
  ownerUserId: z.uuid().nullable().optional(),
  chargeItemCode: nonEmpty(40).nullable().optional(),
  active: z.boolean().optional(),
});

const bad = (message: string) => new TRPCError({ code: "BAD_REQUEST", message });

async function requireMember(env: ActionEnv, userId: string | null | undefined) {
  if (!userId) return;
  const [m] = await env.tx.execute<{ ok: boolean }>(sql`select kernel.is_member(${env.organizationId}::uuid, ${userId}::uuid) as ok`);
  if (!m?.ok) throw bad("The owner must be a member of this organization");
}

export const presentItem = (row: ItemRow) => ({
  id: row.id,
  code: row.code,
  name: row.name,
  kind: row.kind,
  tracking: row.tracking,
  unit: row.unit,
  meterModel: row.meterModel,
  reorderLevel: row.reorderLevel,
  ownerUserId: row.ownerUserId,
  chargeItemCode: row.chargeItemCode,
  active: row.active,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export async function createItem(env: ActionEnv, input: z.infer<typeof itemCreateInput>) {
  if (input.meterModel && input.tracking !== "serial") throw bad("A meter model is tracked by serial number");
  await requireMember(env, input.ownerUserId);
  let row: ItemRow;
  try {
    [row] = (await env.tx.transaction((sp) =>
      sp.insert(item).values({ organizationId: env.organizationId, ...input, createdByUserId: env.actor.userId }).returning(),
    )) as [ItemRow];
  } catch (error) {
    if (isUniqueViolation(error)) throw new TRPCError({ code: "CONFLICT", message: `Item code ${input.code} is already in use` });
    throw error;
  }
  await env.audit({ action: "inventory.item_create", subjectType: "inventory_item", subjectId: row.id, after: plain(presentItem(row)) });
  await syncLowStock(env, [row.id]);
  return presentItem(row);
}

export async function updateItem(env: ActionEnv, input: z.infer<typeof itemUpdateInput>) {
  const row = await getItem(env.tx, input.id, true);
  const { id: _id, ...patch } = input;
  const changes = Object.fromEntries(Object.entries(patch).filter(([k, v]) => v !== undefined && (row as Record<string, unknown>)[k] !== v));
  if (Object.keys(changes).length === 0) return presentItem(row);
  if ("meterModel" in changes && changes.meterModel && row.tracking !== "serial") throw bad("A meter model is tracked by serial number");
  if ("ownerUserId" in changes) await requireMember(env, changes.ownerUserId as string | null);
  const [updated] = await env.tx
    .update(item)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(item.id, row.id))
    .returning();
  await env.audit({ action: "inventory.item_update", subjectType: "inventory_item", subjectId: row.id, before: plain(Object.fromEntries(Object.keys(changes).map((k) => [k, (row as Record<string, unknown>)[k]]))), after: plain(changes) });
  await syncLowStock(env, [row.id]);
  return presentItem(updated!);
}

export const itemFilter = z.object({
  search: z.string().trim().min(1).max(60).optional(),
  kind: z.enum(ITEM_KINDS).optional(),
  active: z.boolean().optional(),
  /** Only items at or below their reorder level. */
  belowReorder: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).default(100),
  offset: z.number().int().min(0).default(0),
});

/** Items with what the stores hold of each (computed) and whether it is at or below the reorder level. */
export async function listItems(tx: Transaction, f: z.infer<typeof itemFilter>) {
  const pattern = f.search ? `%${likeEscape(f.search)}%` : null;
  const rows = await tx
    .select()
    .from(item)
    .where(and(f.kind ? eq(item.kind, f.kind) : undefined, f.active === undefined ? undefined : eq(item.active, f.active), pattern ? or(ilike(item.code, pattern), ilike(item.name, pattern)) : undefined))
    .orderBy(asc(item.code));
  const held = new Map<string, bigint>();
  for (const p of await listPositions(tx, { locationKind: "store" })) held.set(p.itemId, (held.get(p.itemId) ?? 0n) + p.quantity);
  const out = rows.map((r) => {
    const onHand = held.get(r.id) ?? 0n;
    return { ...presentItem(r), onHandInStores: formatQuantity(onHand), belowReorder: r.reorderLevel != null && onHand <= parseQuantity(r.reorderLevel) };
  });
  const filtered = f.belowReorder ? out.filter((o) => o.belowReorder) : out;
  return filtered.slice(f.offset, f.offset + f.limit);
}

export async function getItemDetail(tx: Transaction, id: string) {
  const row = await getItem(tx, id);
  const positions = await listPositions(tx, { itemIds: [id] });
  return { ...presentItem(row), positions: positions.map(presentPosition) };
}

export const presentPosition = (p: Awaited<ReturnType<typeof listPositions>>[number]) => ({
  itemId: p.itemId,
  locationId: p.locationId,
  locationKind: p.locationKind,
  storeCode: p.storeCode,
  storeName: p.storeName,
  holder: p.holderKind && p.holderId ? { kind: p.holderKind, id: p.holderId } : null,
  quantity: formatQuantity(p.quantity),
  value: p.value,
});

// Stores --------------------------------------------------------------------------------------------

export const storeCreateInput = z.object({ code: nonEmpty(30), name: nonEmpty(120) });
export const storeUpdateInput = z.object({ id: z.uuid(), name: nonEmpty(120).optional(), active: z.boolean().optional() });

const presentStore = (l: typeof location.$inferSelect) => ({ id: l.id, code: l.code!, name: l.name!, active: l.active, createdAt: l.createdAt });

export async function createStore(env: ActionEnv, input: z.infer<typeof storeCreateInput>) {
  let row: typeof location.$inferSelect;
  try {
    [row] = (await env.tx.transaction((sp) =>
      sp.insert(location).values({ organizationId: env.organizationId, kind: "store", code: input.code, name: input.name, createdByUserId: env.actor.userId }).returning(),
    )) as [typeof location.$inferSelect];
  } catch (error) {
    if (isUniqueViolation(error)) throw new TRPCError({ code: "CONFLICT", message: `Store code ${input.code} is already in use` });
    throw error;
  }
  await env.audit({ action: "inventory.store_create", subjectType: "inventory_store", subjectId: row.id, after: plain(presentStore(row)) });
  return presentStore(row);
}

export async function updateStore(env: ActionEnv, input: z.infer<typeof storeUpdateInput>) {
  const row = await getLocation(env.tx, input.id);
  if (row.kind !== "store") throw new TRPCError({ code: "NOT_FOUND", message: "Store not found" });
  const changes: { name?: string; active?: boolean } = {};
  if (input.name !== undefined && input.name !== row.name) changes.name = input.name;
  if (input.active !== undefined && input.active !== row.active) changes.active = input.active;
  if (Object.keys(changes).length === 0) return presentStore(row);
  const [updated] = await env.tx.update(location).set(changes).where(eq(location.id, row.id)).returning();
  await env.audit({ action: "inventory.store_update", subjectType: "inventory_store", subjectId: row.id, before: plain({ name: row.name, active: row.active }), after: plain(changes) });
  return presentStore(updated!);
}

export async function listStores(tx: Transaction) {
  const rows = await tx.select().from(location).where(eq(location.kind, "store")).orderBy(asc(location.code));
  return rows.map(presentStore);
}
