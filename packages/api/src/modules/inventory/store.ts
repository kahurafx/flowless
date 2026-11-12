import type { Transaction } from "@flowless/db";
import { item, location, serialUnit } from "@flowless/db/schema/inventory";
import type { HolderKind } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { type Book } from "./ledger";
import { parseQuantity } from "./quantity";

/*
 * Row finders and the one place stock positions are computed (I-01). Quantity on hand and custody are
 * sums over the movement log (and, for serial items, over the newest serial event of each unit); nothing
 * here is read from a stored balance.
 */

export type ItemRow = typeof item.$inferSelect;
export type LocationRow = typeof location.$inferSelect;

export const holderInput = z.object({ kind: z.enum(["crew", "user"]), id: z.uuid() });
export type Holder = { kind: HolderKind; id: string };
/** Where stock is: a store by id, or a holder's custody. */
export const placeInput = z.union([z.object({ storeId: z.uuid() }).strict(), z.object({ holder: holderInput }).strict()]);
export type Place = z.infer<typeof placeInput>;

export const notFound = (what: string) => new TRPCError({ code: "NOT_FOUND", message: `${what} not found` });

export async function getItem(tx: Transaction, id: string, lock = false): Promise<ItemRow> {
  const query = tx.select().from(item).where(eq(item.id, id));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw notFound("Item");
  return row;
}

export async function getLocation(tx: Transaction, id: string): Promise<LocationRow> {
  const [row] = await tx.select().from(location).where(eq(location.id, id));
  if (!row) throw notFound("Location");
  return row;
}

export async function getStore(tx: Transaction, id: string): Promise<LocationRow> {
  const row = await getLocation(tx, id).catch(() => null);
  if (!row || row.kind !== "store") throw notFound("Store");
  return row;
}

export async function findHolder(tx: Transaction, holder: Holder): Promise<LocationRow | null> {
  const [row] = await tx
    .select()
    .from(location)
    .where(and(eq(location.kind, "holder"), eq(location.holderKind, holder.kind), eq(location.holderId, holder.id)));
  return row ?? null;
}

/**
 * The custody location of a crew or person, created on first use. A person must be a member of the
 * organization; a crew is an opaque Work Orders id (Inventory reads no Work Orders table).
 */
export async function holderLocation(env: ActionEnv, holder: Holder): Promise<LocationRow> {
  const found = await findHolder(env.tx, holder);
  if (found) return found;
  if (holder.kind === "user") {
    const [m] = await env.tx.execute<{ ok: boolean }>(sql`select kernel.is_member(${env.organizationId}::uuid, ${holder.id}::uuid) as ok`);
    if (!m?.ok) throw new TRPCError({ code: "BAD_REQUEST", message: "That person is not a member of this organization" });
  }
  await env.tx
    .insert(location)
    .values({ organizationId: env.organizationId, kind: "holder", holderKind: holder.kind, holderId: holder.id, createdByUserId: env.actor.userId })
    .onConflictDoNothing();
  const row = await findHolder(env.tx, holder);
  if (!row) throw new Error("holder location missing after insert");
  return row;
}

type PositionRow = { item_id: string; location_id: string; qty: string; val: string };

/** What every location holds of one quantity-tracked item, from the movement log. */
export async function bookOf(tx: Transaction, itemId: string): Promise<Book> {
  const rows = await tx.execute<PositionRow>(sql`
    select ${itemId}::uuid as item_id, loc::text as location_id, sum(q)::text as qty, sum(v)::text as val
      from (
        select to_location_id as loc, quantity as q, line_value as v from inventory.stock_movement where item_id = ${itemId} and to_location_id is not null
        union all
        select from_location_id, -quantity, -line_value from inventory.stock_movement where item_id = ${itemId} and from_location_id is not null
      ) m
     group by loc`);
  return new Map(rows.map((r) => [r.location_id, { quantity: parseQuantity(r.qty), value: BigInt(r.val) }]));
}

export interface PositionFilter {
  itemIds?: readonly string[];
  locationKind?: "store" | "holder";
  locationId?: string;
  holder?: Holder;
}

export interface PositionLine {
  itemId: string;
  locationId: string;
  locationKind: "store" | "holder";
  storeCode: string | null;
  storeName: string | null;
  holderKind: HolderKind | null;
  holderId: string | null;
  /** Thousandths. A serial item counts whole units. */
  quantity: bigint;
  /** Minor units: the sum of the movement lines (quantity items) or of the units' costs (serial items). */
  value: bigint;
}

type LineRow = { item_id: string; location_id: string; kind: "store" | "holder"; code: string | null; name: string | null; holder_kind: HolderKind | null; holder_id: string | null; qty: string; val: string };

/**
 * Every non-empty position (item x location), quantity items from the movement log and serial items
 * from the newest event of each unit still held (in a store, issued or removed).
 */
export async function listPositions(tx: Transaction, filter: PositionFilter = {}): Promise<PositionLine[]> {
  const itemMovements = filter.itemIds && filter.itemIds.length ? sql`and m.item_id in (${sql.join(filter.itemIds.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``;
  const itemUnits = filter.itemIds && filter.itemIds.length ? sql`and u.item_id in (${sql.join(filter.itemIds.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``;
  const kind = filter.locationKind ? sql`and l.kind = ${filter.locationKind}` : sql``;
  const loc = filter.locationId ? sql`and l.id = ${filter.locationId}::uuid` : sql``;
  const holder = filter.holder ? sql`and l.holder_kind = ${filter.holder.kind} and l.holder_id = ${filter.holder.id}::uuid` : sql``;
  const rows = await tx.execute<LineRow>(sql`
    select p.item_id::text, l.id::text as location_id, l.kind, l.code, l.name, l.holder_kind, l.holder_id::text, p.qty::text, p.val::text
      from (
        select item_id, loc, sum(q) as qty, sum(v) as val
          from (
            select m.item_id, m.to_location_id as loc, m.quantity as q, m.line_value as v from inventory.stock_movement m where m.to_location_id is not null ${itemMovements}
            union all
            select m.item_id, m.from_location_id, -m.quantity, -m.line_value from inventory.stock_movement m where m.from_location_id is not null ${itemMovements}
          ) x group by item_id, loc
        union all
        select u.item_id, e.to_location_id, count(*)::numeric, coalesce(sum(u.unit_cost), 0)
          from (select distinct on (serial_unit_id) serial_unit_id, to_status, to_location_id from inventory.serial_event order by serial_unit_id, seq desc) e
          join inventory.serial_unit u on u.id = e.serial_unit_id
         where e.to_status in ('in_store', 'issued', 'removed') ${itemUnits}
         group by u.item_id, e.to_location_id
      ) p
      join inventory.location l on l.id = p.loc
     where (p.qty <> 0 or p.val <> 0) ${kind} ${loc} ${holder}
     order by p.item_id, l.kind, l.code, l.holder_kind, l.holder_id`);
  return rows.map((r) => ({
    itemId: r.item_id,
    locationId: r.location_id,
    locationKind: r.kind,
    storeCode: r.code,
    storeName: r.name,
    holderKind: r.holder_kind,
    holderId: r.holder_id,
    quantity: parseQuantity(r.qty),
    value: BigInt(r.val),
  }));
}

/** Serial units of an item, by serial. */
export async function getSerialUnit(tx: Transaction, id: string) {
  const [row] = await tx.select().from(serialUnit).where(eq(serialUnit.id, id));
  if (!row) throw notFound("Serial unit");
  return row;
}
