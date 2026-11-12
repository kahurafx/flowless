import { sql } from "drizzle-orm";
import { type AnyPgColumn, bigint, boolean, check, foreignKey, index, integer, numeric, pgSchema, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { HOLDER_KINDS, ITEM_KINDS, ITEM_TRACKING, LOCATION_KINDS, MATERIAL_CHARGE_STATUSES, MATERIAL_PRICING_BASES, MOVEMENT_KINDS, SERIAL_EVENT_KINDS, SERIAL_STATUSES } from "@flowless/shared-types";
import { tenantPolicy } from "../tenant";
import { organization } from "./auth";

/**
 * The Inventory module (I-01): items, locations, the stock movement log and serial-tracked units.
 *
 * - `item`: configuration (name, reorder level, owner, flags change; code, kind, tracking and unit never
 *   do, so quantities keep their meaning: the app role may UPDATE only the working columns). Never deleted.
 * - `location`: a store (code, name) or a holder's custody (a crew or a person, by opaque id: Inventory
 *   reads no Work Orders table). Holder locations are created on first use. Never deleted.
 * - `stock_movement`: insert-only. Quantity on hand per item and location is computed from it, never
 *   stored. `quantity` is a decimal with three places (`numeric(18,3)`); `line_value` is the money moved
 *   by that line in minor units, worked out once when the line is written (weighted average of the source
 *   location, rounded once per line) and frozen with it, so valuation is a sum of lines and a reversal
 *   negates it exactly. A mistake is a `reversal` row naming the movement it undoes, at most once.
 *   The client mints `id`; the same id with the same request is a replay (`fingerprint`).
 * - `serial_unit`: a meter (or other serial-tracked unit), registered once; the serial is unique per
 *   organization. Never changes. `serial_event`: its custody trail, insert-only; the current status is
 *   the newest event (never a stored column).
 */
export const inventory = pgSchema("inventory");

const organizationId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organization.id);

const oneOf = (column: AnyPgColumn, values: readonly string[]) => sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;
const stamp = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const item = inventory.table(
  "item",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    code: text("code").notNull(),
    name: text("name").notNull(),
    kind: text("kind", { enum: ITEM_KINDS }).notNull(),
    tracking: text("tracking", { enum: ITEM_TRACKING }).notNull().default("quantity"),
    /** Unit of measure as people say it: each, m, kg, bag, drum. */
    unit: text("unit").notNull(),
    /** A meter model: Metering's installs (Phase 10 N2) draw serial units of items with this flag. */
    meterModel: boolean("meter_model").notNull().default(false),
    /** At or below this on hand in stores raises LOW_STOCK. Null: no alert. */
    reorderLevel: numeric("reorder_level", { precision: 18, scale: 3 }),
    /** Who answers the low-stock exception. */
    ownerUserId: uuid("owner_user_id"),
    /** The Tariffs charge item code a consumed unit is charged under (I-05, Phase 10 N3). */
    chargeItemCode: text("charge_item_code"),
    /** I-05: is a unit consumed on a job charged to the customer? Off by default; needs a charge item and a pricing basis. */
    billable: boolean("billable").notNull().default(false),
    pricingBasis: text("pricing_basis", { enum: MATERIAL_PRICING_BASES }),
    /** `sale_price`: minor units a unit. */
    salePrice: bigint("sale_price", { mode: "bigint" }),
    /** `cost_plus`: markup on cost in basis points (1000 = 10%). */
    markupBp: integer("markup_bp"),
    active: boolean("active").notNull().default(true),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: stamp(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("item_organization_id_id_unique").on(t.organizationId, t.id),
    unique("item_code_unique").on(t.organizationId, t.code),
    check("item_code_present", sql`length(btrim(${t.code})) > 0 and length(btrim(${t.name})) > 0 and length(btrim(${t.unit})) > 0`),
    check("item_kind_valid", oneOf(t.kind, ITEM_KINDS)),
    check("item_tracking_valid", oneOf(t.tracking, ITEM_TRACKING)),
    check("item_meter_model_is_serial", sql`not ${t.meterModel} or ${t.tracking} = 'serial'`),
    check("item_reorder_level_valid", sql`${t.reorderLevel} is null or ${t.reorderLevel} >= 0`),
    check("item_pricing_basis_valid", sql`${t.pricingBasis} is null or ${oneOf(t.pricingBasis, MATERIAL_PRICING_BASES)}`),
    check("item_price_nonnegative", sql`(${t.salePrice} is null or ${t.salePrice} >= 0) and (${t.markupBp} is null or ${t.markupBp} between 0 and 100000)`),
    check(
      "item_billable_shape",
      sql`not ${t.billable} or (${t.pricingBasis} is not null and ${t.chargeItemCode} is not null and (case ${t.pricingBasis} when 'sale_price' then ${t.salePrice} is not null when 'cost_plus' then ${t.markupBp} is not null else true end))`,
    ),
    tenantPolicy(t.organizationId),
  ],
);

export const location = inventory.table(
  "location",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    kind: text("kind", { enum: LOCATION_KINDS }).notNull(),
    /** Stores only. */
    code: text("code"),
    name: text("name"),
    /** A store that is not active takes no stock in; what it holds can still leave. */
    active: boolean("active").notNull().default(true),
    /** Holders only: a crew (Work Orders) or a person (a user), by id. No foreign key across modules. */
    holderKind: text("holder_kind", { enum: HOLDER_KINDS }),
    holderId: uuid("holder_id"),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: stamp(),
  },
  (t) => [
    unique("location_organization_id_id_unique").on(t.organizationId, t.id),
    uniqueIndex("location_store_code_unique").on(t.organizationId, t.code).where(sql`${t.kind} = 'store'`),
    uniqueIndex("location_holder_unique").on(t.organizationId, t.holderKind, t.holderId).where(sql`${t.kind} = 'holder'`),
    check("location_kind_valid", oneOf(t.kind, LOCATION_KINDS)),
    check(
      "location_shape",
      sql`(${t.kind} = 'store' and ${t.code} is not null and length(btrim(${t.code})) > 0 and ${t.name} is not null and length(btrim(${t.name})) > 0 and ${t.holderKind} is null and ${t.holderId} is null)
        or (${t.kind} = 'holder' and ${t.holderKind} in ('crew', 'user') and ${t.holderId} is not null and ${t.code} is null and ${t.name} is null)`,
    ),
    tenantPolicy(t.organizationId),
  ],
);

export const stockMovement = inventory.table(
  "stock_movement",
  {
    /** Minted by the client, so a retry is the same movement. */
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** Order of writing. Writers lock the item first, so the order is the order of effect. */
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    kind: text("kind", { enum: MOVEMENT_KINDS }).notNull(),
    itemId: uuid("item_id").notNull(),
    /** Always positive; the direction is from and to. */
    quantity: numeric("quantity", { precision: 18, scale: 3 }).notNull(),
    /** Minor units per unit, as given on a receipt or an adjustment that adds stock. */
    unitCost: bigint("unit_cost", { mode: "bigint" }),
    /** Minor units moved by this line, frozen when written. */
    lineValue: bigint("line_value", { mode: "bigint" }).notNull(),
    fromLocationId: uuid("from_location_id"),
    toLocationId: uuid("to_location_id"),
    reason: text("reason"),
    /** Consumption (and its reversal) for a job: an opaque id, Inventory reads no Work Orders table. */
    workOrderId: uuid("work_order_id"),
    reversesMovementId: uuid("reverses_movement_id"),
    note: text("note"),
    actorUserId: uuid("actor_user_id"),
    source: text("source").notNull(),
    fingerprint: text("fingerprint").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    unique("stock_movement_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "stock_movement_item_fk", columns: [t.organizationId, t.itemId], foreignColumns: [item.organizationId, item.id] }),
    foreignKey({ name: "stock_movement_from_fk", columns: [t.organizationId, t.fromLocationId], foreignColumns: [location.organizationId, location.id] }),
    foreignKey({ name: "stock_movement_to_fk", columns: [t.organizationId, t.toLocationId], foreignColumns: [location.organizationId, location.id] }),
    foreignKey({ name: "stock_movement_reverses_fk", columns: [t.organizationId, t.reversesMovementId], foreignColumns: [t.organizationId, t.id] }),
    uniqueIndex("stock_movement_reversed_once").on(t.organizationId, t.reversesMovementId).where(sql`${t.reversesMovementId} is not null`),
    index("stock_movement_item_idx").on(t.organizationId, t.itemId, t.seq),
    index("stock_movement_from_idx").on(t.organizationId, t.fromLocationId),
    index("stock_movement_to_idx").on(t.organizationId, t.toLocationId),
    index("stock_movement_work_order_idx").on(t.organizationId, t.workOrderId).where(sql`${t.workOrderId} is not null`),
    check("stock_movement_kind_valid", oneOf(t.kind, MOVEMENT_KINDS)),
    check("stock_movement_quantity_positive", sql`${t.quantity} > 0`),
    check("stock_movement_value_valid", sql`${t.lineValue} >= 0 and (${t.unitCost} is null or ${t.unitCost} >= 0)`),
    check("stock_movement_places_differ", sql`${t.fromLocationId} is null or ${t.fromLocationId} is distinct from ${t.toLocationId}`),
    check(
      "stock_movement_shape",
      sql`(case ${t.kind}
        when 'receipt' then ${t.fromLocationId} is null and ${t.toLocationId} is not null and ${t.unitCost} is not null
        when 'adjustment' then (${t.fromLocationId} is null) <> (${t.toLocationId} is null) and ${t.reason} is not null
        when 'transfer' then ${t.fromLocationId} is not null and ${t.toLocationId} is not null
        when 'issue' then ${t.fromLocationId} is not null and ${t.toLocationId} is not null
        when 'return' then ${t.fromLocationId} is not null and ${t.toLocationId} is not null
        when 'consumption' then ${t.fromLocationId} is not null and ${t.toLocationId} is null
        when 'write_off' then ${t.fromLocationId} is not null and ${t.toLocationId} is null and ${t.reason} is not null
        when 'reversal' then ${t.reversesMovementId} is not null and ${t.reason} is not null and (${t.fromLocationId} is not null or ${t.toLocationId} is not null)
        else false end)`,
    ),
    check("stock_movement_reversal_link", sql`(${t.kind} = 'reversal') = (${t.reversesMovementId} is not null)`),
    check("stock_movement_work_order_kinds", sql`${t.workOrderId} is null or ${t.kind} in ('consumption', 'reversal', 'issue', 'return')`),
    tenantPolicy(t.organizationId),
  ],
);

export const serialUnit = inventory.table(
  "serial_unit",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    itemId: uuid("item_id").notNull(),
    /** Trimmed and upper-cased: one serial, one unit, per organization. */
    serial: text("serial").notNull(),
    /** Minor units paid for this unit; the valuation counts it while the unit is in a store or in someone's custody. */
    unitCost: bigint("unit_cost", { mode: "bigint" }),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: stamp(),
  },
  (t) => [
    unique("serial_unit_organization_id_id_unique").on(t.organizationId, t.id),
    unique("serial_unit_serial_unique").on(t.organizationId, t.serial),
    foreignKey({ name: "serial_unit_item_fk", columns: [t.organizationId, t.itemId], foreignColumns: [item.organizationId, item.id] }),
    index("serial_unit_item_idx").on(t.organizationId, t.itemId),
    check("serial_unit_serial_present", sql`length(btrim(${t.serial})) > 0`),
    check("serial_unit_cost_valid", sql`${t.unitCost} is null or ${t.unitCost} >= 0`),
    tenantPolicy(t.organizationId),
  ],
);

export const serialEvent = inventory.table(
  "serial_event",
  {
    /** Minted by the client, so a retry is the same event. */
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    serialUnitId: uuid("serial_unit_id").notNull(),
    kind: text("kind", { enum: SERIAL_EVENT_KINDS }).notNull(),
    fromStatus: text("from_status", { enum: SERIAL_STATUSES }),
    toStatus: text("to_status", { enum: SERIAL_STATUSES }).notNull(),
    /** The store (in_store) or holder (issued, removed) the unit is in after this event. */
    toLocationId: uuid("to_location_id"),
    /** Install and removal: the service point, by id only (Phase 10 N2). */
    reference: text("reference"),
    reason: text("reason"),
    actorUserId: uuid("actor_user_id"),
    source: text("source").notNull(),
    fingerprint: text("fingerprint").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    unique("serial_event_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "serial_event_unit_fk", columns: [t.organizationId, t.serialUnitId], foreignColumns: [serialUnit.organizationId, serialUnit.id] }),
    foreignKey({ name: "serial_event_location_fk", columns: [t.organizationId, t.toLocationId], foreignColumns: [location.organizationId, location.id] }),
    index("serial_event_unit_idx").on(t.organizationId, t.serialUnitId, t.seq),
    check("serial_event_kind_valid", oneOf(t.kind, SERIAL_EVENT_KINDS)),
    check("serial_event_status_valid", sql`${oneOf(t.toStatus, SERIAL_STATUSES)} and (${t.fromStatus} is null or ${oneOf(t.fromStatus, SERIAL_STATUSES)})`),
    check(
      "serial_event_shape",
      sql`(case ${t.kind}
        when 'register' then ${t.fromStatus} is null and ${t.toStatus} = 'in_store'
        when 'transfer' then ${t.fromStatus} = 'in_store' and ${t.toStatus} = 'in_store'
        when 'issue' then ${t.fromStatus} = 'in_store' and ${t.toStatus} = 'issued'
        when 'return' then ${t.fromStatus} in ('issued', 'removed') and ${t.toStatus} = 'in_store'
        when 'install' then ${t.fromStatus} = 'issued' and ${t.toStatus} = 'installed' and ${t.reference} is not null
        when 'remove' then ${t.fromStatus} = 'installed' and ${t.toStatus} = 'removed'
        when 'retire' then ${t.fromStatus} in ('in_store', 'issued', 'removed') and ${t.toStatus} = 'retired' and ${t.reason} is not null
        else false end)`,
    ),
    check("serial_event_place", sql`(${t.toStatus} in ('in_store', 'issued', 'removed')) = (${t.toLocationId} is not null)`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * I-05: what became of the customer charge for each consumption movement. One row per consumption movement
 * (unique), written by the Inventory consumer of `inventory.stock_moved`. The money is a Billing document
 * (`document_id`, opaque); this row is only the decision and its reason, so staff can see charged, skipped and
 * failed consumptions. `status` moves forward only (skipped or failed to charged, charged to reversed). Never deleted.
 */
export const materialCharge = inventory.table(
  "material_charge",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** The consumption movement (unique): the idempotency of the charge. */
    movementId: uuid("movement_id").notNull(),
    itemId: uuid("item_id").notNull(),
    /** The job (opaque Work Orders id). */
    workOrderId: uuid("work_order_id"),
    status: text("status", { enum: MATERIAL_CHARGE_STATUSES }).notNull(),
    reasonCode: text("reason_code"),
    detail: text("detail"),
    /** The customer account charged (opaque Accounts id). */
    accountId: uuid("account_id"),
    /** The Billing invoice (opaque) and, once credited back, its reversal. */
    documentId: uuid("document_id"),
    reversalDocumentId: uuid("reversal_document_id"),
    quantity: numeric("quantity", { precision: 18, scale: 3 }).notNull(),
    pricingBasis: text("pricing_basis", { enum: MATERIAL_PRICING_BASES }),
    /** The invoice total in minor units, for display. */
    amount: bigint("amount", { mode: "bigint" }),
    /** The movement that undid the consumption, once there is one. */
    reversalMovementId: uuid("reversal_movement_id"),
    exceptionId: uuid("exception_id"),
    createdAt: stamp(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("material_charge_organization_id_id_unique").on(t.organizationId, t.id),
    uniqueIndex("material_charge_movement_unique").on(t.organizationId, t.movementId),
    foreignKey({ name: "material_charge_movement_fk", columns: [t.organizationId, t.movementId], foreignColumns: [stockMovement.organizationId, stockMovement.id] }),
    foreignKey({ name: "material_charge_item_fk", columns: [t.organizationId, t.itemId], foreignColumns: [item.organizationId, item.id] }),
    index("material_charge_work_order_idx").on(t.organizationId, t.workOrderId),
    index("material_charge_status_idx").on(t.organizationId, t.status, t.createdAt),
    check("material_charge_status_valid", oneOf(t.status, MATERIAL_CHARGE_STATUSES)),
    check("material_charge_pricing_basis_valid", sql`${t.pricingBasis} is null or ${oneOf(t.pricingBasis, MATERIAL_PRICING_BASES)}`),
    check("material_charge_charged_has_document", sql`${t.status} <> 'charged' or ${t.documentId} is not null`),
    tenantPolicy(t.organizationId),
  ],
);
