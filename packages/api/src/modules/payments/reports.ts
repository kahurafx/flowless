import { PAYMENT_CHANNELS, RECONCILIATION_KINDS } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { dateFilter, defineAggregateReport, defineListReport, enumFilter } from "../../kernel/report-builder";

/*
 * Payments' reports (X-01, X-03, P-08): the reconciliation summary and its item list, from the
 * append-only run and item tables (the newest run of each day). Reconciliation is an
 * organization-wide finance view, so a member limited by area or route (K-03) sees nothing.
 * CSV and Excel come from the reporting engine's export. Money columns are bigint minor units.
 */

const PERMISSIONS = ["payments:read"] as const;

/** Rows only for a member with no scope restriction. */
const wholeOrganization = {
  shape: { wholeOrganization: z.boolean().default(false) },
  resolve: async (ctx: { scope: { kind: string } }) => ({ wholeOrganization: ctx.scope.kind === "all" }),
  where: (p: Record<string, unknown>) => (p.wholeOrganization ? undefined : sql`false`),
};

const latest = sql`(
  select i.*, r.run_no, r.trigger, r.provider_total, r.flowless_total, r.ledger_total
    from payments.reconciliation_item i
    join payments.reconciliation_run r on r.organization_id = i.organization_id and r.id = i.run_id
   where r.run_no = (select max(r2.run_no) from payments.reconciliation_run r2 where r2.organization_id = r.organization_id and r2.day = r.day)
) i`;

const filters = [
  dateFilter("from", "Day from", (v) => sql`i.day >= ${v}::date`),
  dateFilter("to", "Day to", (v) => sql`i.day <= ${v}::date`),
  enumFilter("kind", "Result", RECONCILIATION_KINDS, (v) => sql`i.kind = ${v}`),
  enumFilter("channel", "Channel", PAYMENT_CHANNELS, (v) => sql`i.channel = ${v}`),
];

export const reconciliationSummary = defineAggregateReport({
  key: "payments.reconciliation_summary",
  module: "payments",
  label: "Payments reconciliation summary",
  permissions: PERMISSIONS,
  from: latest,
  dimensions: [
    { key: "day", label: "Day", type: "date", expr: sql`i.day::text` },
    { key: "kind", label: "Result", type: "text", expr: sql`i.kind` },
    { key: "channel", label: "Channel", type: "text", expr: sql`coalesce(i.channel, '-')` },
    { key: "accepted", label: "Accepted", type: "text", expr: sql`case when i.accepted then 'accepted' else 'open' end` },
  ],
  measures: [
    { key: "items", label: "Items", type: "integer", expr: sql`count(*)::int` },
    { key: "provider", label: "Provider amount", type: "money", expr: sql`coalesce(sum(i.provider_amount), 0)` },
    { key: "flowless", label: "Flowless amount", type: "money", expr: sql`coalesce(sum(i.flowless_amount), 0)` },
    { key: "ledger", label: "Ledger amount", type: "money", expr: sql`coalesce(sum(i.ledger_amount), 0)` },
    { key: "difference", label: "Difference", type: "money", expr: sql`coalesce(sum(i.difference), 0)` },
  ],
  defaultGroupBy: ["day", "kind"],
  filters,
  scope: wholeOrganization,
});

export const reconciliationItems = defineListReport({
  key: "payments.reconciliation_items",
  module: "payments",
  label: "Payments reconciliation items",
  permissions: PERMISSIONS,
  from: latest,
  columns: [
    { key: "day", label: "Day", type: "date", expr: sql`i.day::text` },
    { key: "kind", label: "Result", type: "text", expr: sql`i.kind` },
    { key: "channel", label: "Channel", type: "text", expr: sql`i.channel` },
    { key: "reference", label: "Reference", type: "text", expr: sql`i.provider_reference` },
    { key: "provider", label: "Provider amount", type: "money", expr: sql`i.provider_amount` },
    { key: "flowless", label: "Flowless amount", type: "money", expr: sql`i.flowless_amount` },
    { key: "ledger", label: "Ledger amount", type: "money", expr: sql`i.ledger_amount` },
    { key: "difference", label: "Difference", type: "money", expr: sql`i.difference` },
    { key: "accepted", label: "Accepted", type: "text", expr: sql`case when i.accepted then 'yes' else 'no' end` },
  ],
  filters,
  orderBy: sql`i.day desc, i.kind, i.key`,
  scope: wholeOrganization,
});

export const paymentsReports = [reconciliationSummary, reconciliationItems];
