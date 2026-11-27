import { NRW_ASSUMED_MISSING_FLAGS, NRW_BALANCE_STATUSES, NRW_BILLED_MISSING_FLAGS, NRW_SYSTEM_INPUT_MISSING_FLAGS, type NrwBalanceFlag } from "@flowless/shared-types";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { dateFilter, defineListReport, enumFilter, inIds, uuidFilter } from "../../kernel/report-builder";

/*
 * NRW's report (R-01, X-01, X-03): the latest water balance of each DMA, one row per DMA, with the loss breakdown (R-02). It reads
 * `nrw.balance_run` and `nrw.loss_component` (both tenant tables with RLS) and names the DMA from `kernel.area`, the table the balance's own
 * foreign key points at. "Latest" is the same rule as `nrw.balance.list`: the newest window, then the newest computation, and a window
 * filter picks the latest of that exact window (applied INSIDE the distinct-on, so a DMA whose newest window is another one still shows
 * its balance for the window asked). Volumes are `decimal` (three places, exact text, never a float); a volume, percent or loss component the
 * data cannot support is an empty cell, never 0. Confined to the DMAs the member's area scope covers (K-03); a route-only scope sees none.
 */

const component = (code: string) => sql`(select c.volume::text from nrw.loss_component c where c.balance_run_id = b.id and c.code = ${sql.raw(`'${code}'`)})`;

/** An empty cell when the run's flags say the input is missing (`nrwMissingInputs`, in SQL), whatever an older run stored. */
const unless = (flags: readonly NrwBalanceFlag[], value: SQL) => sql`case when not (b.flags ?| array[${sql.raw(flags.map((f) => `'${f}'`).join(", "))}]) then ${value} end`;
const NO_BILLING: readonly NrwBalanceFlag[] = ["billing_unlicensed"];

export const balanceByDma = defineListReport({
  key: "nrw.balance_by_dma",
  module: "nrw",
  label: "Water balance by DMA",
  permissions: ["nrw:read"],
  from: (p) => sql`(
      select distinct on (x.dma_id) x.*
        from nrw.balance_run x
       where true
         ${p.windowFrom ? sql`and x.window_from = ${p.windowFrom as string}::date` : sql``}
         ${p.windowTo ? sql`and x.window_to = ${p.windowTo as string}::date` : sql``}
       order by x.dma_id, x.window_to desc, x.computed_at desc
    ) b join kernel.area a on a.id = b.dma_id`,
  columns: [
    { key: "dmaId", label: "DMA id", type: "text", expr: sql`b.dma_id::text` },
    { key: "dma", label: "DMA", type: "text", expr: sql`a.name` },
    { key: "dmaCode", label: "DMA code", type: "text", expr: sql`a.code` },
    { key: "windowFrom", label: "Window from", type: "date", expr: sql`b.window_from::text` },
    { key: "windowTo", label: "Window to", type: "date", expr: sql`b.window_to::text` },
    { key: "status", label: "Status", type: "text", expr: sql`b.status` },
    { key: "netInput", label: "Net system input (m3)", type: "decimal", expr: unless(NRW_SYSTEM_INPUT_MISSING_FLAGS, sql`b.net_input::text`) },
    { key: "billedActual", label: "Billed, metered actual (m3)", type: "decimal", expr: unless(NRW_BILLED_MISSING_FLAGS, sql`b.billed_metered_actual::text`) },
    { key: "billedEstimated", label: "Billed, estimated (m3)", type: "decimal", expr: unless(NRW_BILLED_MISSING_FLAGS, sql`b.billed_estimated::text`) },
    { key: "billedAssumed", label: "Assumed, unmetered (m3)", type: "decimal", expr: unless(NRW_ASSUMED_MISSING_FLAGS, sql`b.billed_assumed::text`) },
    { key: "authorised", label: "Authorised consumption (m3)", type: "decimal", expr: unless(NRW_BILLED_MISSING_FLAGS, sql`b.billed_authorised_total::text`) },
    { key: "nrwVolume", label: "NRW volume (m3)", type: "decimal", expr: sql`b.nrw_volume::text` },
    { key: "nrwPercent", label: "NRW (% of net input)", type: "percent", expr: sql`b.nrw_percent::text` },
    // Engine 3 on: coverage counts accounts with an actual bill spanning the window or an assumed figure. A run of engine 1 or 2 measured the
    // actual-only share as its coverage: it shows there under "Actual-bill share" and has no coverage figure.
    { key: "coverage", label: "Coverage: actual bill or assumed (%)", type: "percent", expr: unless(NO_BILLING, sql`case when b.engine_version >= 3 then round(b.coverage_share * 100, 1)::text end`) },
    { key: "actualShare", label: "Actual-bill share (%)", type: "percent", expr: unless(NO_BILLING, sql`round(coalesce(b.actual_share, case when b.engine_version < 3 then b.coverage_share end) * 100, 1)::text`) },
    { key: "unauthorised", label: "Unauthorised consumption (m3)", type: "decimal", expr: component("unauthorised_consumption") },
    { key: "meterInaccuracy", label: "Meter inaccuracy (m3)", type: "decimal", expr: unless(NRW_BILLED_MISSING_FLAGS, component("meter_inaccuracy")) },
    { key: "dataHandling", label: "Data handling errors (m3)", type: "decimal", expr: unless(NRW_BILLED_MISSING_FLAGS, component("data_handling")) },
    { key: "unbilledMetered", label: "Unbilled metered (m3)", type: "decimal", expr: component("unbilled_metered") },
    { key: "realLosses", label: "Real losses (m3)", type: "decimal", expr: component("real_losses") },
    { key: "accounts", label: "Accounts", type: "integer", expr: sql`b.accounts_total` },
    { key: "flags", label: "Flags", type: "text", expr: sql`(select string_agg(f.value, ', ' order by f.value) from jsonb_array_elements_text(b.flags) as f(value))` },
    { key: "computedAt", label: "Computed", type: "timestamp", expr: sql`b.computed_at` },
  ],
  filters: [
    dateFilter("windowFrom", "Window from (exact)", (v) => sql`b.window_from = ${v}::date`),
    dateFilter("windowTo", "Window to (exact)", (v) => sql`b.window_to = ${v}::date`),
    enumFilter("status", "Status", NRW_BALANCE_STATUSES, (v) => sql`b.status = ${v}`),
    uuidFilter("dmaId", "DMA", (v) => sql`b.dma_id = ${v}::uuid`),
  ],
  orderBy: sql`a.name, b.id`,
  scope: {
    shape: { visibleDmaIds: z.array(z.uuid()).nullable().default(null) },
    // A DMA is an area: the scope's area ids (already expanded to everything below) decide; a route-only scope covers none.
    resolve: async ({ scope }) => ({ visibleDmaIds: scope.kind === "limited" ? [...scope.areaIds] : null }),
    where: (p) => (p.visibleDmaIds ? inIds(sql`b.dma_id`, p.visibleDmaIds as string[]) : undefined),
  },
});

export const nrwReports = [balanceByDma];
