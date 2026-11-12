import type { Transaction } from "@flowless/db";
import { collectionTask } from "@flowless/db/schema/collections";
import { AGEING_DIMENSIONS, type AgeingDimension } from "@flowless/shared-types";
import { desc, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { areasById } from "../../kernel/areas";
import { readSetting } from "../../kernel/config-store";
import { decimalOf, organizationCurrencyOf } from "../../kernel/report-run";
import { inIds } from "../../kernel/report-builder";
import { accountPlacements, visibleAccountIds, type Viewer } from "../accounts";
import { agedBalances } from "../billing";
import { categoriesById } from "../tariffs";
import { addFigures, ageAccount, bucketsFor, type Bucket } from "./ageing";
import { todayOf } from "./common";
import { includeImportedSetting } from "./settings";
import { ageingSetting } from "./write-off-config";

/*
 * Debtor ageing by zone, category and collector (D-06). Facts come from Billing's published `agedBalances` (open items
 * with due dates, paged), the account's zone and category from Accounts' `accountPlacements`, and the collector from
 * the open collection tasks (own table). Nothing is stored: every call derives the figures. A member with a limited
 * scope (K-03) sees only the accounts they can see. The collector of an account is the assignee of its newest open
 * task that has one; none = "unassigned".
 *
 * Imported arrears follow `collections.includeImportedArrears` (see `ageing.ts`): off, they stay out of the buckets and
 * are reported in `imported`; on, they are inside and `imported` says how much of the total they are.
 */

export const ageingInput = z.object({
  asOf: z.iso.date().optional(),
  groupBy: z.array(z.enum(AGEING_DIMENSIONS)).max(3).default(["zone"]),
  limit: z.number().int().min(1).max(1000).default(200),
  offset: z.number().int().min(0).default(0),
});
export type AgeingInput = z.infer<typeof ageingInput>;

export interface AgeingRow {
  zoneId: string | null;
  zoneName: string | null;
  categoryId: string | null;
  categoryName: string | null;
  collectorUserId: string | null;
  accounts: number;
  /** One amount per bucket, in the order of `buckets`. */
  amounts: bigint[];
  total: bigint;
  /** Imported legacy arrears of these accounts (outside `amounts` while the setting is off, inside when on). */
  imported: bigint;
}

export interface AgeingReport {
  asOf: string;
  buckets: Bucket[];
  groupBy: AgeingDimension[];
  /** Whether imported arrears are inside the buckets (the setting `collections.includeImportedArrears`). */
  includesImported: boolean;
  rows: AgeingRow[];
  totals: { accounts: number; amounts: bigint[]; total: bigint; imported: bigint };
  rowCount: number;
  truncated: boolean;
}

const PAGE = 2000;

/** The assignee of each account's newest open task that has one. */
async function collectorsOf(tx: Transaction, accountIds: readonly string[]): Promise<Map<string, string>> {
  const rows = await tx
    .select({ accountId: collectionTask.accountId, assignee: collectionTask.assigneeUserId })
    .from(collectionTask)
    .where(sql`${inIds(sql`${collectionTask.accountId}`, accountIds)} and ${inArray(collectionTask.status, ["open", "in_progress"])} and ${collectionTask.assigneeUserId} is not null`)
    .orderBy(desc(collectionTask.createdAt));
  const out = new Map<string, string>();
  for (const r of rows) if (r.assignee && !out.has(r.accountId)) out.set(r.accountId, r.assignee);
  return out;
}

export async function debtorAgeing(tx: Transaction, organizationId: string, viewer: Viewer, input: AgeingInput): Promise<AgeingReport> {
  const asOf = input.asOf ?? (await todayOf(tx));
  const upperDays = (await readSetting(tx, ageingSetting)).value.upperDays;
  const includeImported = (await readSetting(tx, includeImportedSetting)).value.enabled;
  const buckets = bucketsFor(upperDays);
  const dims = AGEING_DIMENSIONS.filter((d) => input.groupBy.includes(d));
  const scoped = viewer.scope.kind === "all" ? undefined : await visibleAccountIds(tx, viewer);

  const groups = new Map<string, AgeingRow>();
  const totals = { accounts: 0, amounts: buckets.map(() => 0n), total: 0n, imported: 0n };
  if (!scoped || scoped.length) {
    for (let after: string | null = null; ; ) {
      const page = await agedBalances(tx, { ...(scoped ? { accountIds: scoped } : {}), after, limit: PAGE });
      if (page.length === 0) break;
      const ids = page.map((a) => a.accountId);
      const [places, collectors] = await Promise.all([dims.includes("zone") || dims.includes("category") ? accountPlacements(tx, ids) : Promise.resolve(new Map()), dims.includes("collector") ? collectorsOf(tx, ids) : Promise.resolve(new Map<string, string>())]);
      for (const a of page) {
        const figures = ageAccount({ balance: a.balance, items: a.items, asOf, upperDays, includeImported });
        if (figures.total === 0n && figures.imported === 0n) continue;
        const place = places.get(a.accountId) as { zoneId: string | null; categoryId: string | null } | undefined;
        const zoneId = dims.includes("zone") ? (place?.zoneId ?? null) : null;
        const categoryId = dims.includes("category") ? (place?.categoryId ?? null) : null;
        const collectorUserId = dims.includes("collector") ? (collectors.get(a.accountId) ?? null) : null;
        const key = [zoneId, categoryId, collectorUserId].join("|");
        let row = groups.get(key);
        if (!row) {
          row = { zoneId, zoneName: null, categoryId, categoryName: null, collectorUserId, accounts: 0, amounts: buckets.map(() => 0n), total: 0n, imported: 0n };
          groups.set(key, row);
        }
        row.accounts += 1;
        addFigures(row.amounts, figures.buckets);
        row.total += figures.total;
        row.imported += figures.imported;
        totals.accounts += 1;
        addFigures(totals.amounts, figures.buckets);
        totals.total += figures.total;
        totals.imported += figures.imported;
      }
      after = page[page.length - 1]!.accountId;
      if (page.length < PAGE) break;
    }
  }

  const rows = [...groups.values()];
  const zones = await areasById(tx, rows.flatMap((r) => (r.zoneId ? [r.zoneId] : [])));
  const cats = await categoriesById(tx, organizationId, rows.flatMap((r) => (r.categoryId ? [r.categoryId] : [])));
  for (const r of rows) {
    r.zoneName = r.zoneId ? (zones.get(r.zoneId)?.name ?? null) : null;
    r.categoryName = r.categoryId ? (cats.get(r.categoryId)?.name ?? null) : null;
  }
  rows.sort((a, b) => (a.total === b.total ? 0 : a.total < b.total ? 1 : -1) || (a.zoneName ?? "~").localeCompare(b.zoneName ?? "~") || (a.categoryName ?? "~").localeCompare(b.categoryName ?? "~") || (a.collectorUserId ?? "~").localeCompare(b.collectorUserId ?? "~"));
  const page = rows.slice(input.offset, input.offset + input.limit);
  return { asOf, buckets, groupBy: dims, includesImported: includeImported, rows: page, totals, rowCount: rows.length, truncated: input.offset + page.length < rows.length };
}

const csvCell = (value: unknown) => {
  let s = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The whole ageing as CSV (money in major units, text defused), one line per group and a total line. */
export async function ageingCsv(tx: Transaction, organizationId: string, viewer: Viewer, input: Pick<AgeingInput, "asOf" | "groupBy">): Promise<{ filename: string; csv: string; rows: number }> {
  const report = await debtorAgeing(tx, organizationId, viewer, { ...input, limit: 1000, offset: 0 });
  const rows: AgeingRow[] = [...report.rows];
  for (let offset = rows.length; rows.length < report.rowCount; offset = rows.length) {
    rows.push(...(await debtorAgeing(tx, organizationId, viewer, { ...input, limit: 1000, offset })).rows);
  }
  const currency = await organizationCurrencyOf(tx);
  const m = (v: bigint) => decimalOf(v, currency);
  const head = ["Zone", "Category", "Collector", "Accounts", ...report.buckets.map((b) => `${b.label}`), "Total", report.includesImported ? "Of which imported" : "Imported (not in buckets)"];
  const line = (r: { zone: string; category: string; collector: string; accounts: number; amounts: bigint[]; total: bigint; imported: bigint }) =>
    [r.zone, r.category, r.collector, r.accounts, ...r.amounts.map(m), m(r.total), m(r.imported)].map(csvCell).join(",");
  const by = new Set(report.groupBy);
  const body = rows.map((r) => line({ zone: by.has("zone") ? (r.zoneName ?? "No zone") : "", category: by.has("category") ? (r.categoryName ?? "No category") : "", collector: by.has("collector") ? (r.collectorUserId ?? "Unassigned") : "", accounts: r.accounts, amounts: r.amounts, total: r.total, imported: r.imported }));
  body.push(line({ zone: "Total", category: "", collector: "", ...report.totals }));
  return { filename: `debtor-ageing-${report.asOf}.csv`, csv: [head.join(","), ...body].join("\r\n"), rows: rows.length };
}
