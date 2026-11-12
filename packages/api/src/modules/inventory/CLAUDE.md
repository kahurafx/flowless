# CLAUDE.md

## Inventory (`modules/inventory`, Phase 10 N1: I-01)

`inventoryRouter` mounted at `inventory`: items, stores, an append-only stock movement log, custody per holder, valuation, serial-tracked units (meters) and reorder levels. N2 (I-02, I-03: material issue and return against work orders, meter install and removal, the nightly consistency check) and N3 (I-05: the customer charge) build on the shapes below and are not built. Inventory works with Work Orders and Billing unlicensed: it reads no other module's tables (crews, work orders and service points are opaque ids) and imports nothing from them.

### Model (schema `inventory`, migrations `0082_inventory.sql`, `0083_inventory_access.sql`)

- `item`: code (unique), name, `kind` (consumable, fitting, tool), `tracking` (`quantity` or `serial`), `unit` (each, m, kg, drum), `meter_model` flag (serial items only), `reorder_level`, `owner_user_id` (answers the low-stock exception), `charge_item_code` (the Tariffs charge item for N3, opaque), `active`. Code, kind, tracking and unit never change (no UPDATE privilege on them).
- `location`: a `store` (code, name, active) or a `holder` (a `crew` or `user`, opaque id, created on first use; a user must be a member through `kernel.is_member`). Custody is per holder.
- `stock_movement`: insert-only, client-minted id, `seq` identity. Kinds: `receipt` (to a store, unit cost required), `adjustment` (one store, add or remove, reason required), `transfer` (store to store), `issue` (store to holder), `return` (holder to store), `consumption` (from a holder or a store; optional `work_order_id`, opaque), `write_off` (reason), `reversal` (names the movement it undoes, once). Quantity is `numeric(18,3)` and always positive; direction is from and to. `line_value` (bigint minor units) is the money moved, computed once when the line is written and frozen. `fingerprint` and actor make a retry a replay.
- `serial_unit` (unique serial per organization, upper-cased and trimmed, optional unit cost) and `serial_event` (insert-only trail: register, transfer, issue, return, install, remove, retire). The current status (`in_store`, `issued`, `installed`, `removed`, `retired`) is the newest event, never a stored column. Install and remove are in the pure machine (`serial-machine.ts`) and the table check but have no procedure until N2.

### Rules

- Quantity on hand, custody and value are computed from movements (`store.ts` `listPositions`/`bookOf`); nothing is stored. Serial items have no quantity movements: their quantity is the count of units held, their value the sum of unit costs of units in a store, issued or removed (installed and retired units leave the books).
- Several holders may each hold and draw down part of the same stock; every issue, return and consumption is against one holder. A store or holder never goes below zero: the refusal is fixed (no setting; allowing negative stock has no clean weighted-average value, so it was left out).
- Concurrency: every writer locks the item row (`FOR UPDATE`) before reading balances, so parallel issues cannot both spend the same stock. A retry that raced is found after the lock and replayed.
- Valuation (`ledger.ts`, pure, property-tested): weighted average per location. Stock leaving a location takes `qty x location value / location qty`, rounded half up once per line, and all of the value when all of the quantity leaves; a receipt is `qty x unit cost`; an adjustment that adds without a cost takes the store's average; a reversal moves back what the original moved (never more than the source holds). Setting `inventory.valuation` `{ method: "weighted_average" }`; FIFO is deferred (it needs cost layers) and is not offered.
- Reversal: once per movement, a reversal is not reversed (record the movement again), and it runs the same non-negative check.
- Low stock (`low-stock.ts`): stock in stores (not crews) at or below the item's reorder level raises one open `LOW_STOCK` exception (source `inventory`, subject kind `item`, owner = the item's owner, dedupe `low_stock:<item id>`), publishes `inventory.low_stock` once per episode and resolves itself. It runs inline after each movement, serial event and item change, and as the worker sweep `sweepLowStock(db)` (finder `inventory.low_stock_organizations`, SECURITY DEFINER, licensed organizations only), which also resolves for a removed level or an inactive item. `lowStock.check` runs it on demand.

### Procedures and permissions

`inventory:read`: `items.list/get`, `stores.list`, `stock.onHand/custody/holder/movements/movement`, `valuation.report`, `serials.list/get`. `inventory:issue` (supervisor by default): `stock.issue/returnFromHolder/consume`, `serials.issue/returnToStore`. `inventory:manage`: `items.create/update`, `stores.create/update`, `stock.receive/adjust/transfer/writeOff/reverse`, `serials.register/transfer/retire`, `lowStock.check`. Every change is audited (`inventory.<kind>`, `inventory.item_create`, ...) and every movement publishes `inventory.stock_moved` (quantity, line value and unit cost as strings, both holders, `workOrderId`, `chargeItemCode`); serial moves publish `inventory.serial_moved`.

### Plug-in points for later steps

- N2 (Work Orders materials, meters): call the published `recordMovement(env, ...)` (issue, return, consumption with `workOrderId`), `moveSerial`/`registerSerials`, `holderLocation` and `listPositions` from `index.ts` at the composition root; add install and remove procedures against a service point (`serial_event.reference`); the `meter_installed` gate and the nightly check read Inventory's serial status and Metering's installations through their published reads, joining by serial number. Metering owns the meter that is installed and read; Inventory's register is custody only.
- N3 (I-05): consume `inventory.stock_moved` where `kind = consumption`, `workOrderId` set and `chargeItemCode` set (the line value is the cost, not the price; the price comes from Tariffs' charge item); a reversal carries the same job.

### Gaps and assumptions

No lots or FIFO; crews are not checked (opaque ids); technicians hold `inventory:read` only (no self-service consumption yet); no reports-engine report (the valuation is a procedure); no web screens; adjustments are stores only; seed data is a later step. Tests: `ledger.test.ts` (math, property tests), `test/inventory.test.ts` (integration), `packages/db/src/inventory.test.ts` (privileges, constraints, RLS), plus entries in the isolation canary, module matrix and wiring test.
