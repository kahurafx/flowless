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
