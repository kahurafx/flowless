import { stockMovement } from "@flowless/db/schema/inventory";
import { MOVEMENT_KINDS } from "@flowless/shared-types";
import { and, desc, eq, inArray, lt, or } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { procedureEnv } from "../../kernel/action-env";
import { router } from "../../trpc";
import { chargeFilter, listCharges, presentCharge, retryCharge } from "./charging";
import { createItem, createStore, getItemDetail, itemCreateInput, itemFilter, itemUpdateInput, listItems, listStores, presentPosition, storeCreateInput, storeUpdateInput, updateItem, updateStore } from "./items";
import { syncLowStock } from "./low-stock";
import { presentMovement, quantityInput, reasonInput, recordMovement, reverseMovement } from "./movements";
import { inventoryProcedures as p } from "./procedures";
import { getSerial, listSerials, moveSerial, registerSerials, serialFilter, serialInput, unitInput } from "./serials";
import { findHolder, holderInput, listPositions, notFound } from "./store";
import { valuationInput, valuationReport } from "./valuation";

/**
 * Self-service (I-02): a technician holds `inventory:read` only, and may consume or return stock from their OWN
 * custody (the holder is the person, not a crew). Anything else, another person, a crew or a store, needs
 * `inventory:issue`. Issuing from a store into custody stays with `inventory:issue`.
 */
function selfOnly<T>(ctx: { permissions: ReadonlySet<string>; session: { user: { id: string } } }, holder: { kind: string; id: string } | null, request: T): T {
  if (ctx.permissions.has("inventory:issue")) return request;
  if (holder && holder.kind === "user" && holder.id === ctx.session.user.id) return request;
  throw new TRPCError({ code: "FORBIDDEN", message: "You can act only on stock in your own custody" });
}

const id = z.object({ id: z.uuid() });
const store = z.object({ storeId: z.uuid() });
const holderPlace = z.object({ holder: holderInput });
const note = z.string().trim().min(1).max(300).optional();
const workOrderId = z.uuid().optional();

/** The common body of a movement: the client's id, the item, the quantity. */
const line = { id: z.uuid(), itemId: z.uuid(), quantity: quantityInput, note };

/**
 * The Inventory router (I-01), mounted at `inventory`. Every change is idempotent by a client-minted id and
 * audited; stock never goes below zero in a store or a holder's custody; balances, custody and valuation are
 * computed from the append-only movement log.
 */
export const inventoryRouter = router({
  items: router({
    list: p.read.input(itemFilter.default({ limit: 100, offset: 0 })).query(({ ctx, input }) => listItems(ctx.tx, input)),
    get: p.read.input(id).query(({ ctx, input }) => getItemDetail(ctx.tx, input.id)),
    create: p.manage.input(itemCreateInput).mutation(({ ctx, input }) => createItem(procedureEnv(ctx), input)),
    update: p.manage.input(itemUpdateInput).mutation(({ ctx, input }) => updateItem(procedureEnv(ctx), input)),
  }),

  stores: router({
    list: p.read.query(({ ctx }) => listStores(ctx.tx)),
    create: p.manage.input(storeCreateInput).mutation(({ ctx, input }) => createStore(procedureEnv(ctx), input)),
    update: p.manage.input(storeUpdateInput).mutation(({ ctx, input }) => updateStore(procedureEnv(ctx), input)),
  }),

  stock: router({
    /** Stock arrives in a store at a unit cost (minor units a unit). */
    receive: p.manage
      .input(z.object({ ...line, storeId: z.uuid(), unitCost: z.bigint().nonnegative() }))
      .mutation(({ ctx, input }) => recordMovement(procedureEnv(ctx), { id: input.id, kind: "receipt", itemId: input.itemId, quantity: input.quantity, unitCost: input.unitCost, to: { storeId: input.storeId }, note: input.note ?? null })),
    /** A stock-take correction in a store: `direction` add or remove, with a reason. An add may state a unit cost; without it the store's average is used. */
    adjust: p.manage
      .input(z.object({ ...line, storeId: z.uuid(), direction: z.enum(["add", "remove"]), reason: reasonInput, unitCost: z.bigint().nonnegative().optional() }))
      .mutation(({ ctx, input }) =>
        recordMovement(procedureEnv(ctx), {
          id: input.id,
          kind: "adjustment",
          itemId: input.itemId,
          quantity: input.quantity,
          unitCost: input.direction === "add" ? (input.unitCost ?? null) : null,
          ...(input.direction === "add" ? { to: { storeId: input.storeId } } : { from: { storeId: input.storeId } }),
          reason: input.reason,
          note: input.note ?? null,
        }),
      ),
    transfer: p.manage
      .input(z.object({ ...line, fromStoreId: z.uuid(), toStoreId: z.uuid() }))
      .mutation(({ ctx, input }) => recordMovement(procedureEnv(ctx), { id: input.id, kind: "transfer", itemId: input.itemId, quantity: input.quantity, from: { storeId: input.fromStoreId }, to: { storeId: input.toStoreId }, note: input.note ?? null })),
    writeOff: p.manage
      .input(z.object({ ...line, from: z.union([store, holderPlace]), reason: reasonInput }))
      .mutation(({ ctx, input }) => recordMovement(procedureEnv(ctx), { id: input.id, kind: "write_off", itemId: input.itemId, quantity: input.quantity, from: input.from, reason: input.reason, note: input.note ?? null })),
    reverse: p.manage
      .input(z.object({ id: z.uuid(), movementId: z.uuid(), reason: reasonInput }))
      .mutation(({ ctx, input }) => reverseMovement(procedureEnv(ctx), { id: input.id, reverses: input.movementId, reason: input.reason })),
    /** Store to a crew or person. Several holders may each hold part of the same stock. */
    issue: p.issue
      .input(z.object({ ...line, storeId: z.uuid(), holder: holderInput, workOrderId }))
      .mutation(({ ctx, input }) => recordMovement(procedureEnv(ctx), { id: input.id, kind: "issue", itemId: input.itemId, quantity: input.quantity, from: { storeId: input.storeId }, to: { holder: input.holder }, workOrderId: input.workOrderId ?? null, note: input.note ?? null })),
    /** Unused stock back from a holder to a store. */
    returnFromHolder: p.read
      .input(z.object({ ...line, holder: holderInput, storeId: z.uuid(), workOrderId }))
      .mutation(({ ctx, input }) => recordMovement(procedureEnv(ctx), selfOnly(ctx, input.holder, { id: input.id, kind: "return", itemId: input.itemId, quantity: input.quantity, from: { holder: input.holder }, to: { storeId: input.storeId }, workOrderId: input.workOrderId ?? null, note: input.note ?? null }))),
    /** Used up, from a holder's custody (or a store): optionally against a job (an opaque id). */
    consume: p.read
      .input(z.object({ ...line, from: z.union([store, holderPlace]), workOrderId }))
      .mutation(({ ctx, input }) => recordMovement(procedureEnv(ctx), selfOnly(ctx, "holder" in input.from ? input.from.holder : null, { id: input.id, kind: "consumption", itemId: input.itemId, quantity: input.quantity, from: input.from, workOrderId: input.workOrderId ?? null, note: input.note ?? null }))),

    /** What stores hold, per item and store (computed). */
    onHand: p.read
      .input(z.object({ itemId: z.uuid().optional(), storeId: z.uuid().optional() }).default({}))
      .query(async ({ ctx, input }) => (await listPositions(ctx.tx, { locationKind: "store", ...(input.itemId ? { itemIds: [input.itemId] } : {}), ...(input.storeId ? { locationId: input.storeId } : {}) })).map(presentPosition)),
    /** What crews and people hold, per holder and item (computed): the custody balances. */
    custody: p.read
      .input(z.object({ itemId: z.uuid().optional(), holder: holderInput.optional() }).default({}))
      .query(async ({ ctx, input }) => (await listPositions(ctx.tx, { locationKind: "holder", ...(input.itemId ? { itemIds: [input.itemId] } : {}), ...(input.holder ? { holder: input.holder } : {}) })).map(presentPosition)),
    movements: p.read
      .input(
        z
          .object({
            itemId: z.uuid().optional(),
            locationId: z.uuid().optional(),
            workOrderId: z.uuid().optional(),
            kinds: z.array(z.enum(MOVEMENT_KINDS)).min(1).optional(),
            /** Newest first; pass the last `seq` seen to get the next page. */
            before: z.number().int().positive().optional(),
            limit: z.number().int().min(1).max(200).default(50),
          })
          .default({ limit: 50 }),
      )
      .query(async ({ ctx, input }) => {
        const rows = await ctx.tx
          .select()
          .from(stockMovement)
          .where(
            and(
              input.itemId ? eq(stockMovement.itemId, input.itemId) : undefined,
              input.workOrderId ? eq(stockMovement.workOrderId, input.workOrderId) : undefined,
              input.locationId ? or(eq(stockMovement.fromLocationId, input.locationId), eq(stockMovement.toLocationId, input.locationId)) : undefined,
              input.kinds ? inArray(stockMovement.kind, input.kinds) : undefined,
              input.before ? lt(stockMovement.seq, input.before) : undefined,
            ),
          )
          .orderBy(desc(stockMovement.seq))
          .limit(input.limit);
        return rows.map(presentMovement);
      }),
    movement: p.read.input(id).query(async ({ ctx, input }) => {
      const [row] = await ctx.tx.select().from(stockMovement).where(eq(stockMovement.id, input.id));
      if (!row) throw notFound("Movement");
      return presentMovement(row);
    }),
    /** Custody of one holder, so a crew's page need not know locations. */
    holder: p.read.input(z.object({ holder: holderInput })).query(async ({ ctx, input }) => {
      const loc = await findHolder(ctx.tx, input.holder);
      if (!loc) return [];
      return (await listPositions(ctx.tx, { locationId: loc.id })).map(presentPosition);
    }),
  }),

  valuation: router({
    report: p.read.input(valuationInput.default({ locations: false })).query(({ ctx, input }) => valuationReport(ctx.tx, input)),
  }),

  serials: router({
    list: p.read.input(serialFilter.default({ limit: 50, offset: 0 })).query(({ ctx, input }) => listSerials(ctx.tx, input)),
    get: p.read.input(z.object({ serial: serialInput })).query(({ ctx, input }) => getSerial(ctx.tx, input.serial)),
    register: p.manage
      .input(z.object({ itemId: z.uuid(), storeId: z.uuid(), units: z.array(unitInput).min(1).max(200) }))
      .mutation(({ ctx, input }) => registerSerials(procedureEnv(ctx), input)),
    transfer: p.manage
      .input(z.object({ id: z.uuid(), serial: serialInput, storeId: z.uuid() }))
      .mutation(({ ctx, input }) => moveSerial(procedureEnv(ctx), { id: input.id, serial: input.serial, kind: "transfer", to: { storeId: input.storeId } })),
    retire: p.manage
      .input(z.object({ id: z.uuid(), serial: serialInput, reason: reasonInput }))
      .mutation(({ ctx, input }) => moveSerial(procedureEnv(ctx), { id: input.id, serial: input.serial, kind: "retire", reason: input.reason })),
    issue: p.issue
      .input(z.object({ id: z.uuid(), serial: serialInput, holder: holderInput }))
      .mutation(({ ctx, input }) => moveSerial(procedureEnv(ctx), { id: input.id, serial: input.serial, kind: "issue", to: { holder: input.holder } })),
    /** Custody only: puts the meter on a service point (an opaque Accounts id). Metering's own install is separate; the nightly check compares them. */
    install: p.issue
      .input(z.object({ id: z.uuid(), serial: serialInput, servicePointId: z.uuid() }))
      .mutation(({ ctx, input }) => moveSerial(procedureEnv(ctx), { id: input.id, serial: input.serial, kind: "install", reference: input.servicePointId })),
    /** Custody only: the meter comes off the service point into a store or a person's hands (retire it afterwards with `retire` when faulty). */
    remove: p.issue
      .input(z.object({ id: z.uuid(), serial: serialInput, to: z.union([store, holderPlace]), servicePointId: z.uuid() }))
      .mutation(({ ctx, input }) => moveSerial(procedureEnv(ctx), { id: input.id, serial: input.serial, kind: "remove", reference: input.servicePointId, to: input.to })),
    returnToStore: p.issue
      .input(z.object({ id: z.uuid(), serial: serialInput, storeId: z.uuid() }))
      .mutation(({ ctx, input }) => moveSerial(procedureEnv(ctx), { id: input.id, serial: input.serial, kind: "return", to: { storeId: input.storeId } })),
  }),

  /** I-05: which consumptions were charged to the customer, skipped (and why) or failed. */
  charges: router({
    list: p.read.input(chargeFilter.default({ limit: 100, offset: 0 })).query(({ ctx, input }) => listCharges(ctx.tx, input)),
    /** Re-evaluates a skipped or failed charge (after fixing the price, the job or the licence), or repeats a failed reversal. */
    retry: p.manage.input(z.object({ movementId: z.uuid() })).mutation(async ({ ctx, input }) => presentCharge(await retryCharge(procedureEnv(ctx), input.movementId))),
  }),

  lowStock: router({
    /** Re-evaluates every reorder level now (the worker does it every minute). */
    check: p.manage.mutation(async ({ ctx }) => {
      const env = procedureEnv(ctx);
      const result = await syncLowStock(env);
      if (result.raised + result.resolved > 0) await env.audit({ action: "inventory.low_stock_check", subjectType: "inventory", subjectId: ctx.organizationId, after: result });
      return result;
    }),
  }),
});
