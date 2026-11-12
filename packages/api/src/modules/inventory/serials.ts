import type { Transaction } from "@flowless/db";
import { item, serialEvent, serialUnit } from "@flowless/db/schema/inventory";
import type { SerialEventKind, SerialStatus } from "@flowless/shared-types";
import { SERIAL_STATUSES } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { asc, desc, eq, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { isUniqueViolation } from "../../kernel/pg-errors";
import { serialMoved } from "./events";
import { syncLowStock } from "./low-stock";
import { nextSerialStatus, normalizeSerial } from "./serial-machine";
import { getItem, getStore, holderLocation, notFound, type Place } from "./store";

/*
 * Serial-tracked units (I-01), meters first. A unit is registered once (a unique serial per organization)
 * and then only has events: transfer, issue, return, retire here; install and remove (I-02) are against service points, the opaque `reference`. The current status is the newest event, read with `currentOf`, never stored.
 * Inventory's register is custody only: Metering owns the meter that is installed and read, and the two are
 * joined by serial number in Phase 10 N2 without either reading the other's tables.
 */

export const serialInput = z.string().trim().min(1).max(64);
export const unitInput = z.object({
  /** The id of this unit's register event, minted by the client. */
  id: z.uuid(),
  serial: serialInput,
  /** Minor units paid for it. */
  unitCost: z.bigint().nonnegative().nullable().default(null),
});

const refuse = (message: string, code: "BAD_REQUEST" | "PRECONDITION_FAILED" | "CONFLICT" = "BAD_REQUEST") => new TRPCError({ code, message });
const fingerprint = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).digest("hex");

type EventRow = typeof serialEvent.$inferSelect;

export async function currentOf(tx: Transaction, unitId: string): Promise<EventRow | null> {
  const [row] = await tx.select().from(serialEvent).where(eq(serialEvent.serialUnitId, unitId)).orderBy(desc(serialEvent.seq)).limit(1);
  return row ?? null;
}

async function earlier(tx: Transaction, id: string, print: string, actorUserId: string | null) {
  const [row] = await tx.select().from(serialEvent).where(eq(serialEvent.id, id));
  if (!row) return null;
  if (row.fingerprint !== print || row.actorUserId !== actorUserId) throw refuse("That id was already used for a different serial event", "CONFLICT");
  return row;
}

export const presentEvent = (e: EventRow) => ({
  id: e.id,
  seq: e.seq,
  kind: e.kind,
  fromStatus: e.fromStatus,
  toStatus: e.toStatus,
  toLocationId: e.toLocationId,
  reference: e.reference,
  reason: e.reason,
  actorUserId: e.actorUserId,
  createdAt: e.createdAt,
});

async function announce(env: ActionEnv, unit: typeof serialUnit.$inferSelect, event: EventRow, toHolderOf: { kind: "crew" | "user"; id: string } | null) {
  await env.audit({
    action: `inventory.serial_${event.kind}`,
    subjectType: "serial_unit",
    subjectId: unit.id,
    after: { serial: unit.serial, from: event.fromStatus, to: event.toStatus, location: event.toLocationId, reference: event.reference },
    ...(event.reason ? { reason: event.reason } : {}),
  });
  await env.publish(serialMoved, {
    serialUnitId: unit.id,
    serial: unit.serial,
    itemId: unit.itemId,
    eventId: event.id,
    kind: event.kind,
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    toLocationId: event.toLocationId,
    toHolder: toHolderOf,
    reference: event.reference,
  });
  await syncLowStock(env, [unit.itemId]);
}

/** Registers units of a serial item into a store. A unit seen before under the same event id is a replay; a serial already registered is CONFLICT. */
export async function registerSerials(env: ActionEnv, req: { itemId: string; storeId: string; units: z.infer<typeof unitInput>[] }) {
  const { tx } = env;
  const row = await getItem(tx, req.itemId, true);
  if (row.tracking !== "serial") throw refuse(`${row.code} is counted by quantity: receive it as stock`);
  if (!row.active) throw refuse(`${row.code} is not active`);
  const store = await getStore(tx, req.storeId);
  if (!store.active) throw refuse(`Store ${store.code} is not active: it takes no stock in`);
  const seen = new Set<string>();
  const out: { unitId: string; serial: string; eventId: string; replayed: boolean }[] = [];
  for (const u of req.units) {
    const serial = normalizeSerial(u.serial);
    if (seen.has(serial)) throw refuse(`Serial ${serial} is listed twice`);
    seen.add(serial);
    const print = fingerprint(["register", row.id, serial, store.id, u.unitCost]);
    const again = await earlier(tx, u.id, print, env.actor.userId);
    if (again) {
      out.push({ unitId: again.serialUnitId, serial, eventId: again.id, replayed: true });
      continue;
    }
    let unit: typeof serialUnit.$inferSelect;
    try {
      [unit] = await tx.transaction((sp) => sp.insert(serialUnit).values({ organizationId: env.organizationId, itemId: row.id, serial, unitCost: u.unitCost, createdByUserId: env.actor.userId }).returning()) as [typeof serialUnit.$inferSelect];
    } catch (error) {
      if (isUniqueViolation(error)) throw refuse(`Serial ${serial} is already registered`, "CONFLICT");
      throw error;
    }
    let event: EventRow;
    try {
      [event] = (await tx.transaction((sp) =>
        sp.insert(serialEvent).values({ id: u.id, organizationId: env.organizationId, serialUnitId: unit.id, kind: "register", fromStatus: null, toStatus: "in_store", toLocationId: store.id, actorUserId: env.actor.userId, source: env.source, fingerprint: print }).returning(),
      )) as [EventRow];
    } catch (error) {
      if (isUniqueViolation(error)) throw refuse("That event id is already in use", "CONFLICT");
      throw error;
    }
    await announce(env, unit, event, null);
    out.push({ unitId: unit.id, serial, eventId: event.id, replayed: false });
  }
  return out;
}

export interface SerialMoveRequest {
  id: string;
  /** The unit's serial number (any case). */
  serial: string;
  kind: Extract<SerialEventKind, "transfer" | "issue" | "return" | "retire" | "install" | "remove">;
  to?: Place | null;
  reason?: string | null;
  /** Install and remove: the service point (an opaque Accounts id) the unit goes onto or comes off. */
  reference?: string | null;
}

/** One move of a unit along `SERIAL_MOVES`. */
export async function moveSerial(env: ActionEnv, req: SerialMoveRequest) {
  const { tx } = env;
  const serial = normalizeSerial(req.serial);
  const print = fingerprint([req.kind, serial, req.to ? ("storeId" in req.to ? `store:${req.to.storeId}` : `holder:${req.to.holder.kind}:${req.to.holder.id}`) : null, req.reason?.trim() ?? null, req.reference ?? null]);
  const again = await earlier(tx, req.id, print, env.actor.userId);
  if (again) return { ...presentEvent(again), serial, replayed: true };

  const [found] = await tx.select().from(serialUnit).where(eq(serialUnit.serial, serial));
  if (!found) throw notFound(`Serial ${serial}`);
  await getItem(tx, found.itemId, true);
  const raced = await earlier(tx, req.id, print, env.actor.userId);
  if (raced) return { ...presentEvent(raced), serial, replayed: true };

  const last = await currentOf(tx, found.id);
  const status = (last?.toStatus ?? null) as SerialStatus | null;
  const toStatus = nextSerialStatus(status, req.kind);
  if (!toStatus) throw refuse(`Serial ${serial} is ${status ?? "not registered"}: it cannot be ${{ retire: "retired", install: "installed", remove: "removed", transfer: "transferred", issue: "issued", return: "returned" }[req.kind]} from there`, "PRECONDITION_FAILED");

  if (req.kind === "remove" && last?.reference !== req.reference) throw refuse(`Serial ${serial} is not installed at that service point`, "PRECONDITION_FAILED");

  let toLocation: { id: string } | null = null;
  let holder: { kind: "crew" | "user"; id: string } | null = null;
  if (req.kind === "issue") {
    if (!req.to || !("holder" in req.to)) throw refuse("An issue goes to a crew or a person");
    toLocation = await holderLocation(env, req.to.holder);
    holder = req.to.holder;
  } else if (req.kind === "transfer" || req.kind === "return") {
    if (!req.to || !("storeId" in req.to)) throw refuse(`A ${req.kind} goes to a store`);
    const store = await getStore(tx, req.to.storeId);
    if (!store.active) throw refuse(`Store ${store.code} is not active: it takes no stock in`);
    if (req.kind === "transfer" && last?.toLocationId === store.id) throw refuse("The unit is in that store already");
    toLocation = store;
  } else if (req.kind === "install") {
    if (!req.reference) throw refuse("An installation names the service point");
    if (req.to) throw refuse("An installed unit is at the service point, not in a store");
  } else if (req.kind === "remove") {
    if (!req.to) throw refuse("A removed meter goes to a store or to the person who took it off");
    if ("holder" in req.to) {
      toLocation = await holderLocation(env, req.to.holder);
      holder = req.to.holder;
    } else {
      const store = await getStore(tx, req.to.storeId);
      if (!store.active) throw refuse(`Store ${store.code} is not active: it takes no stock in`);
      toLocation = store;
    }
  } else {
    if (req.to) throw refuse("A retired unit goes nowhere");
    if (!req.reason?.trim()) throw refuse("Retiring a unit needs a reason");
  }

  let event: EventRow;
  try {
    [event] = (await tx.transaction((sp) =>
      sp.insert(serialEvent).values({ id: req.id, organizationId: env.organizationId, serialUnitId: found.id, kind: req.kind, fromStatus: status, toStatus, toLocationId: toLocation?.id ?? null, reason: req.reason?.trim() || null, reference: req.reference ?? null, actorUserId: env.actor.userId, source: env.source, fingerprint: print }).returning(),
    )) as [EventRow];
  } catch (error) {
    if (isUniqueViolation(error)) throw refuse("That event id is already in use", "CONFLICT");
    throw error;
  }
  await announce(env, found, event, holder);
  return { ...presentEvent(event), serial, replayed: false };
}

export const serialFilter = z.object({
  itemId: z.uuid().optional(),
  status: z.enum(SERIAL_STATUSES).optional(),
  storeId: z.uuid().optional(),
  /** A serial or the start of one. */
  search: z.string().trim().min(1).max(64).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0),
});

type ListRow = { id: string; serial: string; item_id: string; item_code: string; unit_cost: string | null; status: SerialStatus; location_id: string | null; store_code: string | null; holder_kind: string | null; holder_id: string | null; reference: string | null; since: Date };

/** Units with their current status and place (the newest event of each). */
export async function listSerials(tx: Transaction, f: z.infer<typeof serialFilter>) {
  const where = [
    f.itemId ? sql`and u.item_id = ${f.itemId}::uuid` : sql``,
    f.status ? sql`and e.to_status = ${f.status}` : sql``,
    f.storeId ? sql`and e.to_location_id = ${f.storeId}::uuid` : sql``,
    f.search ? sql`and u.serial like ${`${normalizeSerial(f.search).replace(/[\\%_]/g, "\\$&")}%`}` : sql``,
  ];
  const rows = await tx.execute<ListRow>(sql`
    select u.id::text, u.serial, u.item_id::text, i.code as item_code, u.unit_cost::text, e.to_status as status, e.to_location_id::text as location_id,
           l.code as store_code, l.holder_kind, l.holder_id::text, e.reference, e.created_at as since
      from inventory.serial_unit u
      join inventory.item i on i.id = u.item_id
      join lateral (select * from inventory.serial_event x where x.serial_unit_id = u.id order by x.seq desc limit 1) e on true
      left join inventory.location l on l.id = e.to_location_id
     where true ${sql.join(where, sql` `)}
     order by u.serial
     limit ${f.limit} offset ${f.offset}`);
  return rows.map((r) => ({
    id: r.id,
    serial: r.serial,
    itemId: r.item_id,
    itemCode: r.item_code,
    unitCost: r.unit_cost === null ? null : BigInt(r.unit_cost),
    status: r.status,
    locationId: r.location_id,
    storeCode: r.store_code,
    holder: r.holder_kind && r.holder_id ? { kind: r.holder_kind as "crew" | "user", id: r.holder_id } : null,
    reference: r.reference,
    since: r.since,
  }));
}

/** One unit with its whole custody trail, oldest first. */
export async function getSerial(tx: Transaction, serial: string) {
  const [unit] = await tx.select().from(serialUnit).where(eq(serialUnit.serial, normalizeSerial(serial)));
  if (!unit) throw notFound(`Serial ${normalizeSerial(serial)}`);
  const trail = await tx.select().from(serialEvent).where(eq(serialEvent.serialUnitId, unit.id)).orderBy(asc(serialEvent.seq));
  const [it] = await tx.select({ code: item.code, name: item.name }).from(item).where(eq(item.id, unit.itemId));
  const last = trail[trail.length - 1];
  return { id: unit.id, serial: unit.serial, itemId: unit.itemId, itemCode: it?.code ?? "", itemName: it?.name ?? "", unitCost: unit.unitCost, status: (last?.toStatus ?? null) as SerialStatus | null, locationId: last?.toLocationId ?? null, trail: trail.map(presentEvent) };
}
