import type { Transaction } from "@flowless/db";
import { legacyComparison } from "@flowless/db/schema/migration";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { defineSetting, readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { openDedupeKeys } from "../../kernel/exception-store";
import { defineImportLoader } from "../../kernel/import-loader-registry";
import { RowReader } from "../../kernel/import-values";
import { accountRefsById } from "../accounts";
import { accountBalance, periodBillingFacts } from "../billing";
import { readingCountsByAccount } from "../metering";
import { NO_BASELINE_PREFIX } from "./baseline";
import { compareBilling, compareClosing, formatBp, REASON_LABELS, type ComparisonStatus, type DifferenceReason, type Tolerance } from "./parallel-run-math";
import { csvLine, safeCell } from "./templates";

/*
 * The parallel run (Q-10, Phase 8 M6). The legacy system keeps running next to Flowless; before go-live staff compare
 * the two. Legacy figures arrive through the import pipeline as the comparison-only entity `parallel_run_legacy` and
 * are stored in Migration's own insert-only table `migration.legacy_comparison`; the entity writes NOTHING to billing
 * data. The report joins them with what Billing, Metering and Accounts publish (never their tables), derives
 * everything on each call and writes nothing, so running it again changes nothing.
 */

const digits = z.string().regex(/^\d{1,15}$/, "minor units as digits");

export const parallelRunSchema = z.object({
  /** An absolute difference up to this many minor units counts as within tolerance. */
  toleranceMinor: digits.default("100"),
  /** A difference up to this many basis points (50 = 0.5 %) of the legacy figure counts as within tolerance. */
  toleranceBp: z.number().int().min(0).max(10_000).default(50),
  /** With equal units, a difference up to this many minor units is classed as rounding. */
  roundingMinor: digits.default("100"),
});
export type ParallelRunSettings = z.infer<typeof parallelRunSchema>;

export const parallelRunSetting = defineSetting<ParallelRunSettings>({
  key: "migration.parallel_run",
  module: "migration",
  label: "Parallel-run tolerance",
  description: "How close Flowless and legacy figures must be to count as matching in the parallel-run report (Q-10).",
  schema: parallelRunSchema,
  default: { toleranceMinor: "100", toleranceBp: 50, roundingMinor: "100" },
});

export const toleranceOf = (s: ParallelRunSettings): Tolerance => ({ toleranceMinor: BigInt(s.toleranceMinor), toleranceBp: s.toleranceBp, roundingMinor: BigInt(s.roundingMinor) });

/* ---------- the comparison-only entity ---------- */

const periodOf = (raw: string): string | null => {
  const m = /^(\d{4})-(0[1-9]|1[0-2])(?:-\d{2})?$/.exec(raw.trim());
  return m ? `${m[1]}-${m[2]}` : null;
};
const count = (r: RowReader, key: string): number | null => {
  const v = r.raw(key);
  if (v === "") return null;
  if (!/^\d{1,9}$/.test(v)) {
    r.fail(key, `${key} "${v}" is not a whole number`);
    return null;
  }
  return Number(v);
};

interface ComparisonMapped {
  account_legacy_id: string;
  period: string;
  units: string | null;
  billed: string | null;
  closing: string | null;
  invoices: number | null;
  payments: number | null;
  readings: number | null;
}

export const parallelRunLoader = defineImportLoader({
  entity: "parallel_run_legacy",
  module: "migration",
  columns: [
    { key: "account_legacy_id", label: "Account legacy ID", required: true, description: "The account (imported before or in this batch).", example: "A1" },
    { key: "period", label: "Period", required: true, description: "The billing month, YYYY-MM (a date in the month is also accepted).", example: "2024-07" },
    { key: "legacy_units", label: "Units billed", required: false, description: "Cubic metres the legacy system billed for the period, up to 6 decimals.", example: "42" },
    { key: "legacy_billed", label: "Amount billed", required: false, description: "Major units, at most 2 decimals. Or legacy_billed_minor in minor units.", example: "1300.50" },
    { key: "legacy_billed_minor", label: "Amount billed (minor units)", required: false, example: "130050" },
    { key: "legacy_closing", label: "Closing balance", required: false, description: "The legacy balance at the end of the period; positive = the customer owes.", example: "2551.00" },
    { key: "legacy_closing_minor", label: "Closing balance (minor units)", required: false, example: "255100" },
    { key: "legacy_invoice_count", label: "Invoice count", required: false, example: "1" },
    { key: "legacy_payment_count", label: "Payment count", required: false, example: "0" },
    { key: "legacy_reading_count", label: "Reading count", required: false, example: "1" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const account = r.text("account_legacy_id", { required: true });
    const periodRaw = r.text("period", { required: true });
    const period = periodRaw ? periodOf(periodRaw) : null;
    if (periodRaw && !period) r.fail("period", `period "${periodRaw}" is not a month; use 2024-07`);
    const unitsRaw = r.raw("legacy_units");
    let units: string | null = null;
    if (unitsRaw !== "") {
      if (/^\d{1,14}(\.\d{1,6})?$/.test(unitsRaw)) units = unitsRaw;
      else r.fail("legacy_units", `legacy_units "${unitsRaw}" is not a number with at most 6 decimals`);
    }
    const billed = r.signedAmount("legacy_billed");
    const closing = r.signedAmount("legacy_closing");
    if (account && !(await ctx.exists("accounts", account))) r.fail("account_legacy_id", `Account "${account}" is not in this batch and was not imported before`);
    if (billed === null && units === null && closing === null && r.raw("legacy_invoice_count") === "" && r.errors.length === 0) r.fail(undefined, "The row carries no legacy figure to compare");
    return r.done({
      account_legacy_id: account,
      period,
      units,
      billed: billed?.toString() ?? null,
      closing: closing?.toString() ?? null,
      invoices: count(r, "legacy_invoice_count"),
      payments: count(r, "legacy_payment_count"),
      readings: count(r, "legacy_reading_count"),
    });
  },
  async commit(tx, rows, ctx) {
    const out = [];
    for (const row of rows) {
      const m = row.mapped as unknown as ComparisonMapped;
      const [clash] = await tx
        .select({ legacyId: legacyComparison.legacyId })
        .from(legacyComparison)
        .where(and(eq(legacyComparison.accountLegacyId, m.account_legacy_id), eq(legacyComparison.period, m.period), isNull(legacyComparison.rolledBackAt)));
      if (clash) {
        out.push({ legacyId: row.legacyId, error: `Account ${m.account_legacy_id} already has a comparison row for ${m.period} (${clash.legacyId})` });
        continue;
      }
      const [created] = await tx
        .insert(legacyComparison)
        .values({
          organizationId: ctx.organizationId,
          batchId: ctx.batchId,
          legacyId: row.legacyId,
          accountLegacyId: m.account_legacy_id,
          period: m.period,
          legacyUnits: m.units,
          legacyBilled: m.billed === null ? null : BigInt(m.billed),
          legacyClosing: m.closing === null ? null : BigInt(m.closing),
          legacyInvoiceCount: m.invoices,
          legacyPaymentCount: m.payments,
          legacyReadingCount: m.readings,
        })
        .returning({ id: legacyComparison.id });
      out.push({ legacyId: row.legacyId, flowlessId: created!.id });
    }
    return out;
  },
  async rollback(tx, items) {
    if (items.length === 0) return { blocked: [] };
    await tx
      .update(legacyComparison)
      .set({ rolledBackAt: new Date() })
      .where(
        and(
          inArray(
            legacyComparison.id,
            items.map((i) => i.flowlessId),
          ),
          isNull(legacyComparison.rolledBackAt),
        ),
      );
    return { blocked: [] };
  },
});

/* ---------- the report ---------- */

export const periodInput = z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "A month such as 2024-07"), batchId: z.uuid().optional() });
export type PeriodInput = z.infer<typeof periodInput>;

const lastDay = (period: string) => {
  const [y, m] = period.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

export interface BillingSide {
  status: ComparisonStatus;
  legacyUnits: string | null;
  flowlessUnits: string | null;
  unitsDifference: bigint | null;
  legacyBilled: bigint | null;
  flowlessBilled: bigint | null;
  /** Flowless less legacy. */
  difference: bigint | null;
  /** Absolute difference as a share of the legacy figure, basis points. */
  percentBp: number | null;
  reason: DifferenceReason | null;
  estimated: boolean;
}

export interface ClosingSide {
  status: ComparisonStatus;
  legacy: bigint | null;
  flowless: bigint | null;
  difference: bigint | null;
  percentBp: number | null;
}

export interface ParallelRunRow {
  accountId: string | null;
  accountNumber: string | null;
  legacyId: string;
  customerName: string | null;
  billing: BillingSide;
  /** Null when the legacy file gave no closing balance. */
  closing: ClosingSide | null;
  invoices: { legacy: number | null; flowless: number };
  payments: { legacy: number | null; flowless: number };
  readings: { legacy: number | null; flowless: number };
}

export interface ParallelRunReport {
  period: string;
  billingLicensed: boolean;
  meteringLicensed: boolean;
  tolerance: { toleranceMinor: bigint; toleranceBp: number; roundingMinor: bigint };
  rows: ParallelRunRow[];
  counts: { accounts: { legacy: number; flowless: number }; invoices: { legacy: number | null; flowless: number }; payments: { legacy: number | null; flowless: number }; readings: { legacy: number | null; flowless: number } };
  summary: {
    billing: Record<ComparisonStatus, number>;
    closing: Record<ComparisonStatus, number>;
    legacyBilled: bigint;
    flowlessBilled: bigint;
    netDifference: bigint;
    absoluteDifference: bigint;
    reasons: Partial<Record<DifferenceReason, number>>;
  };
  /** The largest billing differences first (different and within tolerance), at most ten. */
  topDifferences: { accountNumber: string | null; legacyId: string; difference: bigint; percentBp: number | null; reason: DifferenceReason | null }[];
}

const emptyStatusCounts = (): Record<ComparisonStatus, number> => ({ matched: 0, within_tolerance: 0, different: 0, missing_flowless: 0, missing_legacy: 0 });
const abs = (n: bigint) => (n < 0n ? -n : n);
const sumNullable = (values: (number | null)[]) => (values.every((v) => v === null) ? null : values.reduce<number>((s, v) => s + (v ?? 0), 0));

export async function listPeriods(tx: Transaction) {
  const rows = await tx.execute<{ period: string; rows: number; batches: number }>(sql`
    select period, count(*)::int as rows, count(distinct batch_id)::int as batches
      from migration.legacy_comparison where rolled_back_at is null group by period order by period desc`);
  return rows.map((r) => ({ period: r.period, rows: r.rows, batches: r.batches }));
}

export async function parallelRunReport(tx: Transaction, input: PeriodInput): Promise<ParallelRunReport> {
  const settings = (await readSetting(tx, parallelRunSetting)).value;
  const tolerance = toleranceOf(settings);
  const licensed = await loadEntitlements(tx);
  const billingLicensed = licensed.includes("billing");
  const meteringLicensed = licensed.includes("metering");
  const empty: ParallelRunReport = {
    period: input.period,
    billingLicensed,
    meteringLicensed,
    tolerance,
    rows: [],
    counts: { accounts: { legacy: 0, flowless: 0 }, invoices: { legacy: null, flowless: 0 }, payments: { legacy: null, flowless: 0 }, readings: { legacy: null, flowless: 0 } },
    summary: { billing: emptyStatusCounts(), closing: emptyStatusCounts(), legacyBilled: 0n, flowlessBilled: 0n, netDifference: 0n, absoluteDifference: 0n, reasons: {} },
    topDifferences: [],
  };
  if (!billingLicensed) return empty;

  const comparison = await tx
    .select()
    .from(legacyComparison)
    .where(and(eq(legacyComparison.period, input.period), isNull(legacyComparison.rolledBackAt), input.batchId ? eq(legacyComparison.batchId, input.batchId) : undefined));
  const mapRows = await tx.execute<{ account_id: string; legacy_id: string }>(sql`
    select flowless_id as account_id, legacy_id from migration.legacy_map where entity = 'accounts' and rolled_back_at is null`);
  const byLegacy = new Map(mapRows.map((m) => [m.legacy_id, m.account_id]));
  const legacyOf = new Map(mapRows.map((m) => [m.account_id, m.legacy_id]));
  const byAccount = new Map(comparison.map((c) => [c.accountLegacyId, c]));

  // The cohort: every imported account, plus whatever the legacy file names.
  const accountIds = [...new Set([...mapRows.map((m) => m.account_id)])];
  const from = `${input.period}-01`;
  const to = lastDay(input.period);
  const [facts, readings, refs, held] = await Promise.all([
    periodBillingFacts(tx, { from, to, accountIds }),
    meteringLicensed ? readingCountsByAccount(tx, { from, to, accountIds }) : Promise.resolve(new Map<string, number>()),
    accountRefsById(tx, accountIds),
    openDedupeKeys(tx, NO_BASELINE_PREFIX),
  ]);
  const factOf = new Map(facts.map((f) => [f.accountId, f]));

  const keys = new Set<string>([...byAccount.keys()]);
  for (const f of facts) {
    const l = legacyOf.get(f.accountId);
    if (l) keys.add(l);
  }
  const rows: ParallelRunRow[] = [];
  for (const legacyId of [...keys].sort()) {
    const accountId = byLegacy.get(legacyId) ?? null;
    const c = byAccount.get(legacyId) ?? null;
    const f = accountId ? (factOf.get(accountId) ?? null) : null;
    const billedFact = f && f.invoiceCount > 0 ? f : null;
    const cmp = compareBilling({
      legacy: c ? { units: c.legacyUnits, billed: c.legacyBilled, invoiceCount: c.legacyInvoiceCount } : null,
      flowless: billedFact ? { units: billedFact.units, billed: billedFact.billed, invoiceCount: billedFact.invoiceCount, estimated: billedFact.estimated } : null,
      noBaselineHeld: accountId !== null && held.has(`${NO_BASELINE_PREFIX}${accountId}`),
      imported: accountId !== null,
      tolerance,
    });
    let closing: ClosingSide | null = null;
    if (c && c.legacyClosing !== null) {
      const balance = accountId ? (await accountBalance(tx, accountId, to)).balance : null;
      const k = compareClosing(c.legacyClosing, balance, tolerance);
      closing = { status: k.status, legacy: c.legacyClosing, flowless: balance, difference: k.difference, percentBp: k.bp };
    }
    const ref = accountId ? refs.get(accountId) : undefined;
    rows.push({
      accountId,
      accountNumber: ref?.number ?? null,
      legacyId,
      customerName: ref?.customerName ?? null,
      billing: {
        status: cmp.status,
        legacyUnits: c?.legacyUnits ?? null,
        flowlessUnits: billedFact?.units ?? null,
        unitsDifference: cmp.unitsDifference,
        legacyBilled: c?.legacyBilled ?? null,
        flowlessBilled: billedFact?.billed ?? null,
        difference: cmp.difference,
        percentBp: cmp.bp,
        reason: cmp.reason,
        estimated: billedFact?.estimated ?? false,
      },
      closing,
      invoices: { legacy: c?.legacyInvoiceCount ?? null, flowless: f?.invoiceCount ?? 0 },
      payments: { legacy: c?.legacyPaymentCount ?? null, flowless: f?.paymentCount ?? 0 },
      readings: { legacy: c?.legacyReadingCount ?? null, flowless: accountId ? (readings.get(accountId) ?? 0) : 0 },
    });
  }
  rows.sort((a, b) => (a.accountNumber ?? a.legacyId).localeCompare(b.accountNumber ?? b.legacyId));

  const summary = empty.summary;
  for (const r of rows) {
    summary.billing[r.billing.status] += 1;
    if (r.closing) summary.closing[r.closing.status] += 1;
    if (r.billing.legacyBilled !== null) summary.legacyBilled += r.billing.legacyBilled;
    if (r.billing.flowlessBilled !== null) summary.flowlessBilled += r.billing.flowlessBilled;
    if (r.billing.difference !== null) {
      summary.netDifference += r.billing.difference;
      summary.absoluteDifference += abs(r.billing.difference);
    }
    if (r.billing.reason) summary.reasons[r.billing.reason] = (summary.reasons[r.billing.reason] ?? 0) + 1;
  }
  const top = rows
    .filter((r) => r.billing.difference !== null && r.billing.difference !== 0n)
    .sort((a, b) => (abs(b.billing.difference!) > abs(a.billing.difference!) ? 1 : abs(b.billing.difference!) < abs(a.billing.difference!) ? -1 : 0))
    .slice(0, 10)
    .map((r) => ({ accountNumber: r.accountNumber, legacyId: r.legacyId, difference: r.billing.difference!, percentBp: r.billing.percentBp, reason: r.billing.reason }));
  return {
    ...empty,
    rows,
    counts: {
      accounts: { legacy: comparison.length, flowless: rows.filter((r) => r.accountId !== null).length },
      invoices: { legacy: sumNullable(rows.map((r) => r.invoices.legacy)), flowless: rows.reduce((s, r) => s + r.invoices.flowless, 0) },
      payments: { legacy: sumNullable(rows.map((r) => r.payments.legacy)), flowless: rows.reduce((s, r) => s + r.payments.flowless, 0) },
      readings: { legacy: sumNullable(rows.map((r) => r.readings.legacy)), flowless: rows.reduce((s, r) => s + r.readings.flowless, 0) },
    },
    summary,
    topDifferences: top,
  };
}

const cell = (n: bigint | number | null) => (n === null ? "" : n.toString());

/** The downloadable CSV of the report (minor units, BOM, formula-looking text defused). */
export async function parallelRunCsv(tx: Transaction, input: PeriodInput) {
  const report = await parallelRunReport(tx, input);
  const header = ["account", "legacy_id", "customer", "billing_status", "reason", "legacy_units", "flowless_units", "legacy_billed_minor", "flowless_billed_minor", "difference_minor", "difference_percent", "closing_status", "legacy_closing_minor", "flowless_closing_minor", "closing_difference_minor", "invoices_legacy", "invoices_flowless", "payments_legacy", "payments_flowless", "readings_legacy", "readings_flowless"];
  const lines = report.rows.map((r) =>
    csvLine([
      safeCell(r.accountNumber ?? ""),
      safeCell(r.legacyId),
      safeCell(r.customerName ?? ""),
      r.billing.status,
      r.billing.reason ? safeCell(REASON_LABELS[r.billing.reason]) : "",
      r.billing.legacyUnits ?? "",
      r.billing.flowlessUnits ?? "",
      cell(r.billing.legacyBilled),
      cell(r.billing.flowlessBilled),
      cell(r.billing.difference),
      formatBp(r.billing.percentBp),
      r.closing?.status ?? "",
      cell(r.closing?.legacy ?? null),
      cell(r.closing?.flowless ?? null),
      cell(r.closing?.difference ?? null),
      cell(r.invoices.legacy),
      cell(r.invoices.flowless),
      cell(r.payments.legacy),
      cell(r.payments.flowless),
      cell(r.readings.legacy),
      cell(r.readings.flowless),
    ]),
  );
  return { csv: `\uFEFF${csvLine(header)}\r\n${lines.map((l) => `${l}\r\n`).join("")}`, fileName: `parallel-run-${input.period}.csv` };
}
