import type { Transaction } from "@flowless/db";
import { stockMovement } from "@flowless/db/schema/inventory";
import type { MovementKind } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { isUniqueViolation } from "../../kernel/pg-errors";
import { stockMoved } from "./events";
import { type Book, post, StockError } from "./ledger";
import { syncLowStock } from "./low-stock";
import { formatQuantity, parseQuantity } from "./quantity";
import { bookOf, findHolder, getItem, getLocation, getStore, holderLocation, type ItemRow, type LocationRow, type Place } from "./store";

/*
 * The one use case behind every stock movement (I-01): receipt, adjustment, transfer, issue to a holder,
 * return from a holder, consumption, write-off, and the reversal of any of them.
 *
 *  - Idempotent: the client mints `id`. The same id with the same request (and the same person) returns the
 *    earlier movement with `replayed: true`; anything else under that id is CONFLICT.
 *  - Serialised per item: the item row is locked before balances are read, so two parallel issues cannot
 *    both spend the same stock. A store or a holder never goes below zero (no setting; refuse).
 *  - The line's value is worked out once by `post` (weighted average, rounded once) and written with it.
 */

export const quantityInput = z.string().trim().regex(/^\d{1,15}(\.\d{1,3})?$/, "A quantity with at most three decimal places, e.g. 2.5").refine((q) => parseQuantity(q) > 0n, "The quantity must be more than zero");
export const reasonInput = z.string().trim().min(3).max(300);

type MovementRow = typeof stockMovement.$inferSelect;
export type MovementDto = ReturnType<typeof presentMovement>;

export function presentMovement(row: MovementRow) {
  return {
    id: row.id,
    seq: row.seq,
    kind: row.kind,
    itemId: row.itemId,
    quantity: row.quantity,
    unitCost: row.unitCost,
    lineValue: row.lineValue,
    fromLocationId: row.fromLocationId,
    toLocationId: row.toLocationId,
    reason: row.reason,
    workOrderId: row.workOrderId,
    reversesMovementId: row.reversesMovementId,
    note: row.note,
    actorUserId: row.actorUserId,
    createdAt: row.createdAt,
  };
}

export interface MovementRequest {
  /** Minted by the client; a retry with the same id is the same movement. */
  id: string;
  kind: Exclude<MovementKind, "reversal">;
  itemId: string;
  /** A decimal with at most three places. */
  quantity: string;
  /** Minor units a unit: required on a receipt, optional on an adjustment that adds stock. */
  unitCost?: bigint | null;
  from?: Place | null;
  to?: Place | null;
  reason?: string | null;
  /** Opaque: the job the stock was used on. */
  workOrderId?: string | null;
  note?: string | null;
}

const refuse = (message: string) => new TRPCError({ code: "BAD_REQUEST", message });
const placeKey = (p: Place | null | undefined) => (!p ? "-" : "storeId" in p ? `store:${p.storeId}` : `holder:${p.holder.kind}:${p.holder.id}`);

function fingerprint(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).digest("hex");
}

/** The earlier movement under this id, if it is the same request by the same person; CONFLICT for any other. */
async function earlier(tx: Transaction, id: string, print: string, actorUserId: string | null): Promise<MovementRow | null> {
  const [row] = await tx.select().from(stockMovement).where(eq(stockMovement.id, id));
  if (!row) return null;
  if (row.fingerprint !== print || row.actorUserId !== actorUserId) throw new TRPCError({ code: "CONFLICT", message: "That id was already used for a different movement" });
  return row;
}

async function insertMovement(tx: Transaction, values: typeof stockMovement.$inferInsert): Promise<MovementRow> {
  try {
    const [row] = await tx.insert(stockMovement).values(values).returning();
    return row!;
  } catch (error) {
    if (isUniqueViolation(error)) throw new TRPCError({ code: "CONFLICT", message: "That movement id is already in use, or the movement was already reversed" });
    throw error;
  }
}

/** Shape rules per kind, and the locations they name. Holders are created only where stock arrives. */
async function resolvePlaces(env: ActionEnv, req: MovementRequest): Promise<{ from: LocationRow | null; to: LocationRow | null }> {
  const { tx } = env;
  const store = async (p: Place | null | undefined, label: string, inbound: boolean) => {
    if (!p || !("storeId" in p)) throw refuse(`${label} must be a store`);
    const row = await getStore(tx, p.storeId);
    if (inbound && !row.active) throw refuse(`Store ${row.code} is not active: it takes no stock in`);
    return row;
  };
  const holderTo = async (p: Place | null | undefined) => {
    if (!p || !("holder" in p)) throw refuse("The stock must go to a crew or a person");
    return holderLocation(env, p.holder);
  };
  const holderFrom = async (p: Place | null | undefined) => {
    if (!p || !("holder" in p)) throw refuse("The stock must come from a crew or a person");
    const row = await findHolder(tx, p.holder);
    if (!row) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "That crew or person holds no stock" });
    return row;
  };
  const anyFrom = async (p: Place | null | undefined) => ("holder" in (p ?? {}) ? holderFrom(p) : store(p, "The source", false));
  const none = (p: Place | null | undefined, label: string) => {
    if (p) throw refuse(`${label} takes no ${label === "A receipt" ? "source" : "destination"}`);
  };
  switch (req.kind) {
    case "receipt":
      none(req.from, "A receipt");
      return { from: null, to: await store(req.to, "A receipt", true) };
    case "transfer": {
      const from = await store(req.from, "A transfer's source", false);
      const to = await store(req.to, "A transfer's destination", true);
      if (from.id === to.id) throw refuse("A transfer needs two different stores");
      return { from, to };
    }
    case "issue":
      return { from: await store(req.from, "An issue's source", false), to: await holderTo(req.to) };
    case "return":
      return { from: await holderFrom(req.from), to: await store(req.to, "A return's destination", true) };
    case "consumption":
    case "write_off":
      none(req.to, req.kind === "consumption" ? "Consumption" : "A write-off");
      return { from: await anyFrom(req.from), to: null };
    case "adjustment": {
      // One side only, and a store: a holder's custody is corrected by returning, consuming or writing off.
      if (!!req.from === !!req.to) throw refuse("An adjustment adds to one store or removes from one store");
      return req.from ? { from: await store(req.from, "The source", false), to: null } : { from: null, to: await store(req.to, "The store", true) };
    }
  }
}

function checkRules(req: MovementRequest, row: ItemRow) {
  if (row.tracking !== "quantity") throw refuse(`${row.code} is tracked by serial number: use the serial register, not quantities`);
  if (req.kind === "receipt" && (req.unitCost == null || req.unitCost < 0n)) throw refuse("A receipt needs the unit cost, in minor units");
  if (req.kind === "adjustment" && !req.reason) throw refuse("An adjustment needs a reason");
  if (req.kind === "write_off" && !req.reason) throw refuse("A write-off needs a reason");
  if (req.kind === "consumption" && row.kind === "tool") throw refuse(`${row.code} is a tool: it is returned, or written off when lost`);
  if (req.unitCost != null && req.kind !== "receipt" && req.kind !== "adjustment") throw refuse("Only a receipt or an adjustment that adds stock takes a unit cost");
  if (req.workOrderId && !["consumption", "issue", "return"].includes(req.kind)) throw refuse("Only issues, returns and consumption refer to a job");
}

/** Runs `post` against the live book and turns a refusal into the error a client sees. */
function planLine(book: Book, line: Parameters<typeof post>[1]) {
  try {
    return post(book, line);
  } catch (error) {
    if (error instanceof StockError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
    throw error;
  }
}

async function announce(env: ActionEnv, row: MovementRow, item: ItemRow, from: LocationRow | null, to: LocationRow | null) {
  const holder = (l: LocationRow | null) => (l && l.kind === "holder" && l.holderKind && l.holderId ? { kind: l.holderKind, id: l.holderId } : null);
  await env.audit({
    action: `inventory.${row.kind}`,
    subjectType: "stock_movement",
    subjectId: row.id,
    after: { item: item.code, quantity: row.quantity, lineValue: row.lineValue.toString(), from: from?.code ?? holder(from), to: to?.code ?? holder(to), workOrderId: row.workOrderId, reversesMovementId: row.reversesMovementId },
    ...(row.reason ? { reason: row.reason } : {}),
  });
  await env.publish(stockMoved, {
    movementId: row.id,
    kind: row.kind,
    itemId: item.id,
    itemCode: item.code,
    unit: item.unit,
    quantity: row.quantity,
    lineValue: row.lineValue.toString(),
    unitCost: row.unitCost?.toString() ?? null,
    fromLocationId: row.fromLocationId,
    toLocationId: row.toLocationId,
    fromHolder: holder(from),
    toHolder: holder(to),
    workOrderId: row.workOrderId,
    reversesMovementId: row.reversesMovementId,
    chargeItemCode: item.chargeItemCode,
  });
  await syncLowStock(env, [item.id]);
}

/** Writes one movement. See the file header. */
export async function recordMovement(env: ActionEnv, req: MovementRequest): Promise<MovementDto & { replayed: boolean }> {
  const { tx } = env;
  const quantity = formatQuantity(parseQuantity(req.quantity));
  const print = fingerprint([req.kind, req.itemId, quantity, req.unitCost ?? null, placeKey(req.from), placeKey(req.to), req.reason?.trim() ?? null, req.workOrderId ?? null, req.note?.trim() ?? null]);
  const again = await earlier(tx, req.id, print, env.actor.userId);
  if (again) return { ...presentMovement(again), replayed: true };

  const item = await getItem(tx, req.itemId, true);
  // Another request with this id may have finished while we waited for the lock.
  const raced = await earlier(tx, req.id, print, env.actor.userId);
  if (raced) return { ...presentMovement(raced), replayed: true };

  checkRules(req, item);
  if (!item.active && (req.kind === "receipt" || req.kind === "issue" || (req.kind === "adjustment" && req.to))) throw refuse(`${item.code} is not active`);
  const { from, to } = await resolvePlaces(env, req);
  const book = await bookOf(tx, item.id);
  const planned = planLine(book, { kind: req.kind, quantity: parseQuantity(quantity), unitCost: req.unitCost ?? null, from: from?.id ?? null, to: to?.id ?? null });

  const row = await insertMovement(tx, {
    id: req.id,
    organizationId: env.organizationId,
    kind: req.kind,
    itemId: item.id,
    quantity,
    unitCost: req.unitCost ?? null,
    lineValue: planned.lineValue,
    fromLocationId: from?.id ?? null,
    toLocationId: to?.id ?? null,
    reason: req.reason?.trim() ?? null,
    workOrderId: req.workOrderId ?? null,
    note: req.note?.trim() || null,
    actorUserId: env.actor.userId,
    source: env.source,
    fingerprint: print,
  });
  await announce(env, row, item, from, to);
  return { ...presentMovement(row), replayed: false };
}

/** Undoes a movement with a reversal line (the original stays). A movement is reversed once; a reversal is not reversed (record the movement again). */
export async function reverseMovement(env: ActionEnv, req: { id: string; reverses: string; reason: string }): Promise<MovementDto & { replayed: boolean }> {
  const { tx } = env;
  const print = fingerprint(["reversal", req.reverses, req.reason.trim()]);
  const again = await earlier(tx, req.id, print, env.actor.userId);
  if (again) return { ...presentMovement(again), replayed: true };

  const [original] = await tx.select().from(stockMovement).where(eq(stockMovement.id, req.reverses));
  if (!original) throw new TRPCError({ code: "NOT_FOUND", message: "Movement not found" });
  if (original.kind === "reversal") throw refuse("A reversal cannot be reversed: record the movement again");
  const item = await getItem(tx, original.itemId, true);
  const raced = await earlier(tx, req.id, print, env.actor.userId);
  if (raced) return { ...presentMovement(raced), replayed: true };
  const [done] = await tx.select({ id: stockMovement.id }).from(stockMovement).where(eq(stockMovement.reversesMovementId, original.id));
  if (done) throw new TRPCError({ code: "CONFLICT", message: "That movement was already reversed" });

  // The reversal runs the other way: stock goes back to where it came from.
  const from = original.toLocationId ? await getLocation(tx, original.toLocationId) : null;
  const to = original.fromLocationId ? await getLocation(tx, original.fromLocationId) : null;
  const book = await bookOf(tx, item.id);
  const planned = planLine(book, { kind: "reversal", quantity: parseQuantity(original.quantity), from: from?.id ?? null, to: to?.id ?? null, undoes: { lineValue: original.lineValue } });

  const row = await insertMovement(tx, {
    id: req.id,
    organizationId: env.organizationId,
    kind: "reversal",
    itemId: item.id,
    quantity: original.quantity,
    unitCost: null,
    lineValue: planned.lineValue,
    fromLocationId: from?.id ?? null,
    toLocationId: to?.id ?? null,
    reason: req.reason.trim(),
    workOrderId: original.workOrderId,
    reversesMovementId: original.id,
    actorUserId: env.actor.userId,
    source: env.source,
    fingerprint: print,
  });
  await announce(env, row, item, from, to);
  return { ...presentMovement(row), replayed: false };
}
