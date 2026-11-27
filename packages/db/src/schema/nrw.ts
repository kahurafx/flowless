import { sql } from "drizzle-orm";
import { type AnyPgColumn, check, foreignKey, index, integer, jsonb, numeric, pgSchema, text, timestamp, unique, uuid, date } from "drizzle-orm/pg-core";
import { NRW_BALANCE_STATUSES, NRW_LOSS_CATEGORIES, NRW_LOSS_CODES, NRW_LOSS_STATUSES, NRW_TRIGGERS } from "@flowless/shared-types";
import { tenantPolicy } from "../tenant";
import { organization } from "./auth";
import { area } from "./kernel";

/**
 * The NRW module (R-01): the DMA water balance.
 *
 * - `balance_run`: insert-only snapshot of one DMA's water balance over one window (dates inclusive, organization time zone). A
 *   recomputation with the same inputs (`inputs_hash`) is not a new row; different inputs append another. Volumes are
 *   `numeric(20,3)` (units, three decimals, the scale of Metering's readings); the percent and the coverage share are ratios.
 *   `nrw_volume` and `nrw_percent` are null when the balance is `incomplete`; from engine 4 an input volume that is missing is null
 *   too (earlier engines stored 0, which reads treat as unavailable by the run's flags). A negative NRW is `negative`, stored as it came out.
 *   `flags` are reason codes (`NRW_BALANCE_FLAGS`); `inputs` keeps what the figures came from (bulk meters, settings versions,
 *   per-category assumed units) so a figure can be explained later. The loss breakdown (R-02) is `loss_component`.
 * - `loss_component`: insert-only rows under one run (R-02): the apparent components and the real-loss remainder. Written in the same
 *   transaction as the run, only when the run is new, so a run and its components are one unit. `volume` is null exactly when the
 *   status is `unavailable` (no data is never 0); only the real-loss remainder may be negative (the assumptions exceed NRW).
 * The DMA id is a kernel area id; account and user ids are opaque: NRW reads no other module's tables.
 */
export const nrw = pgSchema("nrw");

const organizationId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organization.id);

const oneOf = (column: AnyPgColumn, values: readonly string[]) => sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;
const volume = (name: string) => numeric(name, { precision: 20, scale: 3 });

export const balanceRun = nrw.table(
  "balance_run",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    dmaId: uuid("dma_id").notNull(),
    windowFrom: date("window_from", { mode: "string" }).notNull(),
    windowTo: date("window_to", { mode: "string" }).notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
    /** Null for the scheduled job. */
    computedByUserId: uuid("computed_by_user_id"),
    trigger: text("trigger", { enum: NRW_TRIGGERS }).notNull(),
    /** SHA-256 over the canonical inputs and the engine version: the same hash for the same DMA and window is the same run. */
    inputsHash: text("inputs_hash").notNull(),
    engineVersion: integer("engine_version").notNull(),
    systemInputInlet: volume("system_input_inlet"),
    systemInputOutlet: volume("system_input_outlet"),
    netInput: volume("net_input"),
    billedMeteredActual: volume("billed_metered_actual"),
    billedEstimated: volume("billed_estimated"),
    billedAssumed: volume("billed_assumed"),
    billedAuthorisedTotal: volume("billed_authorised_total"),
    nrwVolume: volume("nrw_volume"),
    /** Percent of net input, four decimals (12.3456); null when it cannot be computed. */
    nrwPercent: numeric("nrw_percent", { precision: 20, scale: 4 }),
    /** Share (0 to 1, four decimals) of the DMA's accounts with an actual bill spanning the whole window. */
    coverageShare: numeric("coverage_share", { precision: 7, scale: 4 }),
    /** Engine 3 on: the share of accounts with an ACTUAL bill spanning the window (`coverage_share` also counts assumed ones). Null on runs of engine 1 and 2, where `coverage_share` is that share. */
    actualShare: numeric("actual_share", { precision: 7, scale: 4 }),
    accountsTotal: integer("accounts_total").notNull(),
    accountsWithActualSpan: integer("accounts_with_actual_span").notNull(),
    accountsAssumed: integer("accounts_assumed").notNull(),
    status: text("status", { enum: NRW_BALANCE_STATUSES }).notNull(),
    flags: jsonb("flags").notNull(),
    inputs: jsonb("inputs").notNull(),
  },
  (t) => [
    unique("balance_run_organization_id_id_unique").on(t.organizationId, t.id),
    index("balance_run_window_idx").on(t.organizationId, t.dmaId, t.windowFrom, t.windowTo, t.computedAt),
    foreignKey({ name: "balance_run_dma_fk", columns: [t.organizationId, t.dmaId], foreignColumns: [area.organizationId, area.id] }),
    index("balance_run_dma_idx").on(t.organizationId, t.dmaId, t.windowTo, t.computedAt),
    check("balance_run_status_valid", oneOf(t.status, NRW_BALANCE_STATUSES)),
    check("balance_run_trigger_valid", oneOf(t.trigger, NRW_TRIGGERS)),
    check("balance_run_window_valid", sql`${t.windowTo} >= ${t.windowFrom}`),
    check("balance_run_volumes_valid", sql`${t.systemInputInlet} >= 0 and ${t.systemInputOutlet} >= 0 and ${t.billedMeteredActual} >= 0 and ${t.billedEstimated} >= 0 and ${t.billedAssumed} >= 0`),
    check("balance_run_percent_needs_volume", sql`${t.nrwPercent} is null or ${t.nrwVolume} is not null`),
    check("balance_run_coverage_valid", sql`${t.coverageShare} is null or ${t.coverageShare} between 0 and 1`),
    check("balance_run_actual_share_valid", sql`${t.actualShare} is null or ${t.actualShare} between 0 and 1`),
    tenantPolicy(t.organizationId),
  ],
);

export const lossComponent = nrw.table(
  "loss_component",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    balanceRunId: uuid("balance_run_id").notNull(),
    code: text("code", { enum: NRW_LOSS_CODES }).notNull(),
    category: text("category", { enum: NRW_LOSS_CATEGORIES }).notNull(),
    volume: volume("volume"),
    status: text("status", { enum: NRW_LOSS_STATUSES }).notNull(),
    /** Where the figure comes from, in words ("Billing revenue cases opened in the window"). */
    source: text("source").notNull(),
    detail: jsonb("detail").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("loss_component_run_code_unique").on(t.organizationId, t.balanceRunId, t.code),
    foreignKey({ name: "loss_component_run_fk", columns: [t.organizationId, t.balanceRunId], foreignColumns: [balanceRun.organizationId, balanceRun.id] }),
    index("loss_component_run_idx").on(t.organizationId, t.balanceRunId),
    check("loss_component_code_valid", oneOf(t.code, NRW_LOSS_CODES)),
    check("loss_component_category_valid", oneOf(t.category, NRW_LOSS_CATEGORIES)),
    check("loss_component_status_valid", oneOf(t.status, NRW_LOSS_STATUSES)),
    check("loss_component_volume_matches_status", sql`(${t.status} = 'unavailable') = (${t.volume} is null)`),
    check("loss_component_volume_sign", sql`${t.volume} is null or ${t.volume} >= 0 or ${t.category} = 'real'`),
    tenantPolicy(t.organizationId),
  ],
);
