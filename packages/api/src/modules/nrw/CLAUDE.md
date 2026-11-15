# NRW module (`packages/api/src/modules/nrw`)

Phase 11 (R-01, R-02). Step 1 only: the module's settings and the published reads it will use. No router, no tables, no events yet; the water balance, its procedures and reports come in the later steps. `nrw` requires `gis` and `metering` (`MODULE_REQUIRES`); Accounts and Billing are optional inputs and the balance must degrade when they are absent (NF-31).

## Settings (`settings.ts`, registered by `registerKernel`, per organization, versioned)
- `nrw.assumedConsumption` `{ unitsPerMonth: Record<tariff category code, number> }`, default empty = nothing assumed. For flat-rate and unmetered accounts (R-02). Keyed by category CODE (Accounts holds only Tariffs' category id, so the balance step must map id to code through a Tariffs read).
- `nrw.coverage` `{ minimumShare }`, default 0.8: the least share of a DMA's accounts that must have consumption for the window.
- `nrw.lossAssumptions` `{ meterUnderRegistrationPercent (0 = not assumed), dataHandlingErrorPercent (null = not assumed) }`: percent of billed metered consumption; a component with no assumption is "unavailable", never zero.
- `nrw.windows` `{ defaultDays }`, default null = previous calendar month.
Web page: `/settings/nrw` (`apps/web`, module `nrw`, `settings:manage`).

## Reads it consumes (all published through the owners' `index.ts`)
- Metering `bulkInflow(tx, { dmaId, from, to })` and `dmasWithBulkMeters(tx)`: per bulk meter volume between actual readings, pro-rated per day, direction, flags; net = inlets minus outlets. See `modules/metering/CLAUDE.md`.
- Accounts `dmaMembership(tx, { dmaIds? })`: service points and accounts per DMA now (no as-of history), with category id and statuses. Whether a point is metered comes from Metering's `installedMeters`.
- Billing `billedUnitsByAccount(tx, { from, to, accountIds? })`: billed units per account over the window, actual versus estimated, coverage by actual bills.

## Tests
`settings.test.ts` (defaults and bounds), `wiring.test.ts` (the four keys are registered). The published reads are tested in their own modules.
