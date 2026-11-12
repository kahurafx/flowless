import { HOLDER_KINDS, MOVEMENT_KINDS, SERIAL_EVENT_KINDS, SERIAL_STATUSES } from "@flowless/shared-types";
import { z } from "zod";
import { defineEvent } from "../../kernel/events";

/*
 * What Inventory publishes on the kernel outbox (K-09), versioned (NF-32). Quantities are decimal
 * strings with three places and money a decimal string of minor units (as other modules do), so
 * consumers (Work Orders N2, the customer charge in N3, Finance later) lose nothing in JSON.
 */

const holder = z.object({ kind: z.enum(HOLDER_KINDS), id: z.uuid() }).nullable();

/** A line was written to the movement log (I-01). Consumption carries the work order the stock was used on (I-05). */
export const stockMoved = defineEvent(
  "inventory.stock_moved",
  z.object({
    movementId: z.uuid(),
    kind: z.enum(MOVEMENT_KINDS),
    itemId: z.uuid(),
    itemCode: z.string(),
    unit: z.string(),
    quantity: z.string(),
    lineValue: z.string().regex(/^\d+$/),
    unitCost: z.string().regex(/^\d+$/).nullable(),
    fromLocationId: z.uuid().nullable(),
    toLocationId: z.uuid().nullable(),
    fromHolder: holder,
    toHolder: holder,
    workOrderId: z.uuid().nullable(),
    reversesMovementId: z.uuid().nullable(),
    chargeItemCode: z.string().nullable(),
  }),
);

/** An item went to or below its reorder level (once per episode). */
export const lowStock = defineEvent(
  "inventory.low_stock",
  z.object({ itemId: z.uuid(), itemCode: z.string(), onHand: z.string(), reorderLevel: z.string() }),
);

/** A serial-tracked unit changed hands or status (I-01; install and removal come with I-02). */
export const serialMoved = defineEvent(
  "inventory.serial_moved",
  z.object({
    serialUnitId: z.uuid(),
    serial: z.string(),
    itemId: z.uuid(),
    eventId: z.uuid(),
    kind: z.enum(SERIAL_EVENT_KINDS),
    fromStatus: z.enum(SERIAL_STATUSES).nullable(),
    toStatus: z.enum(SERIAL_STATUSES),
    toLocationId: z.uuid().nullable(),
    toHolder: holder,
    reference: z.string().nullable(),
  }),
);
