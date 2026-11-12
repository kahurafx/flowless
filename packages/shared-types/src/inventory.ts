/**
 * Inventory vocabulary (I-01): items, locations, stock movements and serials. Shared by the
 * schema (check constraints), the API and, later, the web and mobile screens.
 */

export const ITEM_KINDS = ["consumable", "fitting", "tool"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

/** `quantity`: counted in decimals; `serial`: every unit has its own serial number (meters). */
export const ITEM_TRACKING = ["quantity", "serial"] as const;
export type ItemTracking = (typeof ITEM_TRACKING)[number];

export const LOCATION_KINDS = ["store", "holder"] as const;
export type LocationKind = (typeof LOCATION_KINDS)[number];

/** Whose custody stock is in: a crew or a person. The id is opaque (a Work Orders crew id or a user id). */
export const HOLDER_KINDS = ["crew", "user"] as const;
export type HolderKind = (typeof HOLDER_KINDS)[number];

/** Stock movements, insert-only; a mistake is a `reversal`. */
export const MOVEMENT_KINDS = ["receipt", "adjustment", "transfer", "issue", "return", "consumption", "write_off", "reversal"] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];

/** Quantities are decimals with this many places (numeric(18,3)). */
export const QUANTITY_SCALE = 3;

export const SERIAL_STATUSES = ["in_store", "issued", "installed", "removed", "retired"] as const;
export type SerialStatus = (typeof SERIAL_STATUSES)[number];

/** `install` and `remove` are Phase 10 N2 (against service points); the machine knows them already. */
export const SERIAL_EVENT_KINDS = ["register", "transfer", "issue", "return", "install", "remove", "retire"] as const;
export type SerialEventKind = (typeof SERIAL_EVENT_KINDS)[number];

export const VALUATION_METHODS = ["weighted_average"] as const;
export type ValuationMethod = (typeof VALUATION_METHODS)[number];

/**
 * I-05, how a billable item's price to the customer is worked out (rounded once per line):
 * `sale_price` the item's own sale price a unit; `cost_plus` the line's cost (what the stock was worth when
 * consumed) plus a markup in basis points; `charge_item_price` the Tariffs charge item's amount in force a unit.
 */
export const MATERIAL_PRICING_BASES = ["sale_price", "cost_plus", "charge_item_price"] as const;
export type MaterialPricingBasis = (typeof MATERIAL_PRICING_BASES)[number];

/** I-05: the fate of a consumption movement's customer charge. `reversed` covers a charge credited back, or a consumption undone before it was charged. */
export const MATERIAL_CHARGE_STATUSES = ["charged", "skipped", "failed", "reversed"] as const;
export type MaterialChargeStatus = (typeof MATERIAL_CHARGE_STATUSES)[number];

/** Why a consumption was not charged (or why a charge failed), for the staff list. */
export const MATERIAL_CHARGE_REASONS = [
  "charging_off", // the organization's switch `inventory.materialCharging` is off
  "not_billable", // the item is not billable
  "no_work_order", // consumed without a job
  "billing_off", // Billing is not licensed
  "work_orders_off", // Work Orders is not licensed, so the job cannot be resolved
  "no_account", // the job is not about a customer account
  "account_status", // the account's status does not take material charges (C-04)
  "zero_amount", // the price works out to nothing
  "replay", // the event was a replay and no earlier decision exists: use retry
  "reversed_before_charge", // the consumption was reversed before it was charged
  "returned", // the charge was credited because the consumption was reversed
  "charge_failed", // Billing refused (see the detail); an exception is open
] as const;
export type MaterialChargeReason = (typeof MATERIAL_CHARGE_REASONS)[number];
