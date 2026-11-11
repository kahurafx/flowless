import type { Transaction } from "@flowless/db";
import { accountSignoff } from "@flowless/db/schema/migration";
import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { UserActionEnv } from "../../kernel/action-env";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { openDedupeKeys } from "../../kernel/exception-store";
import { accountRefsById } from "../accounts";
import { acceptLegacyVariance, legacyAdjustments, legacyLedgerSummary, legacyVariances, reverseLegacyVariance, type VarianceView } from "../billing";
import { csvLine, safeCell } from "./templates";
import { NO_BASELINE_PREFIX } from "./baseline";

/*
 * The per-account reconciliation gate (Q-06, Phase 8 M5). For every account an import brought in, opening + invoices -
 * payments + adjustments (+ an accepted legacy-variance line) must equal the legacy closing balance. The figures come
 * only from Billing's published reads (`legacyLedgerSummary`, `legacyVariances`, `legacyAdjustments`); this module
 * decides the status, never the amounts. A difference is closed only by an explicit, authorised acceptance that Billing
 * posts as a typed `legacy_variance` entry, or by fixing the data. Go-live sign-off of an account is refused until it
 * reconciles. The report is derived on every call and writes nothing, so running it again changes nothing.
 */

export const RECONCILIATION_STATUSES = ["reconciled", "variance_accepted", "variance", "missing_data"] as const;
export type ReconciliationStatus = (typeof RECONCILIATION_STATUSES)[number];

export interface ReconciliationRow {
  accountId: string;
  accountNumber: string | null;
  legacyId: string | null;
  customerName: string | null;
  opening: bigint;
  invoices: bigint;
  payments: bigint;
  adjustments: bigint;
  /** Accepted legacy-variance lines in force. */
  variances: bigint;
  computedClosing: bigint;
  legacyClosing: bigint | null;
  /** Legacy closing less computed closing; null when there is no legacy closing to compare with. */
  difference: bigint | null;
  status: ReconciliationStatus;
  /** Why the account is `missing_data`. */
  problem: string | null;
  /** Who accepted what and why (reversed acceptances are listed too, marked). */
  acceptances: VarianceView[];
  /** Imported adjustments with no stated or inferred reason (Q-07). */
  unknownReasonAdjustments: number;
  noBaselineHeld: boolean;
  signedOff: boolean;
}

export interface ReconciliationReport {
  billingLicensed: boolean;
  rows: ReconciliationRow[];
}

export const scopeInput = z.object({ batchId: z.uuid().optional(), accountIds: z.array(z.uuid()).max(5000).optional() });
export type ScopeInput = z.infer<typeof scopeInput>;

const idList = (ids: readonly string[]) => sql.join(ids.map((i) => sql`${i}`), sql`, `);

/** The Flowless accounts an import created or gave an opening balance to (live legacy map entries), with their legacy ids. */
export async function importedAccounts(tx: Transaction, scope: ScopeInput): Promise<Map<string, string>> {
  const rows = await tx.execute<{ account_id: string; legacy_id: string }>(sql`
    select m.flowless_id as account_id, m.legacy_id
      from migration.legacy_map m
     where m.entity = 'accounts' and m.rolled_back_at is null
       ${scope.batchId ? sql`and (m.batch_id = ${scope.batchId}
            or m.legacy_id in (select s.mapped->>'account_legacy_id' from migration.staged_row s
                                where s.batch_id = ${scope.batchId} and s.entity = 'opening_balances' and s.status in ('committed', 'skipped')))` : sql``}
       ${scope.accountIds ? (scope.accountIds.length ? sql`and m.flowless_id in (${idList(scope.accountIds)})` : sql`and false`) : sql``}
     order by m.legacy_id`);
  return new Map(rows.map((r) => [r.account_id, r.legacy_id]));
}

const csvNumber = (n: bigint | null) => (n === null ? "" : n.toString());

export async function reconciliationReport(tx: Transaction, scope: ScopeInput = {}): Promise<ReconciliationReport> {
  if (!(await loadEntitlements(tx)).includes("billing")) return { billingLicensed: false, rows: [] };
  const accounts = await importedAccounts(tx, scope);
  const ids = [...accounts.keys()];
  if (ids.length === 0) return { billingLicensed: true, rows: [] };
  const [summary, variances, unknown, refs, signoffs, held] = await Promise.all([
    legacyLedgerSummary(tx, { accountIds: ids }),
    legacyVariances(tx, { accountIds: ids }),
    legacyAdjustments(tx, { reasonUnknown: true }),
    accountRefsById(tx, ids),
    tx.select({ accountId: accountSignoff.accountId }).from(accountSignoff),
    openDedupeKeys(tx, NO_BASELINE_PREFIX),
  ]);
  const byAccount = new Map(summary.map((s) => [s.accountId, s]));
  const signed = new Set(signoffs.map((s) => s.accountId));
  const rows: ReconciliationRow[] = ids.map((accountId) => {
    const s = byAccount.get(accountId);
    const acceptances = variances.filter((v) => v.accountId === accountId);
    const live = acceptances.some((v) => !v.reversed);
    const legacyClosing = s?.legacyClosing ?? null;
    const computed = s?.computedClosing ?? 0n;
    const difference = legacyClosing === null ? null : legacyClosing - computed;
    let status: ReconciliationStatus;
    let problem: string | null = null;
    if (!s || s.openingDate === null) {
      status = "missing_data";
      problem = "No opening balance was imported for this account";
    } else if (legacyClosing === null) {
      status = "missing_data";
      problem = "The opening balance file gave no legacy closing balance to compare with";
    } else if (difference === 0n) status = live ? "variance_accepted" : "reconciled";
    else status = "variance";
    const ref = refs.get(accountId);
    return {
      accountId,
      accountNumber: ref?.number ?? null,
      legacyId: accounts.get(accountId) ?? null,
      customerName: ref?.customerName ?? null,
      opening: s?.opening ?? 0n,
      invoices: s?.invoices ?? 0n,
      payments: s?.payments ?? 0n,
      adjustments: s?.adjustments ?? 0n,
      variances: s?.variances ?? 0n,
      computedClosing: computed,
      legacyClosing,
      difference,
      status,
      problem,
      acceptances,
      unknownReasonAdjustments: unknown.filter((u) => u.accountId === accountId).length,
      noBaselineHeld: held.has(`${NO_BASELINE_PREFIX}${accountId}`),
      signedOff: signed.has(accountId),
    };
  });
  rows.sort((a, b) => (a.accountNumber ?? a.legacyId ?? "").localeCompare(b.accountNumber ?? b.legacyId ?? ""));
  return { billingLicensed: true, rows };
}

export const acceptInput = z.object({
  idempotencyKey: z.string().trim().min(8).max(120),
  accountId: z.uuid(),
  reason: z.string().trim().min(5).max(500),
  /** The difference (legacy closing less computed closing, minor units) the person reviewed, as text. */
  expectedDifference: z.string().regex(/^-?\d{1,18}$/, "Minor units, a whole number"),
});

async function requireImportedBilling(tx: Transaction, accountId: string) {
  if (!(await loadEntitlements(tx)).includes("billing")) throw new TRPCError({ code: "NOT_FOUND", message: "Billing is not licensed, so there is no ledger to reconcile" });
  if (!(await importedAccounts(tx, { accountIds: [accountId] })).has(accountId)) throw new TRPCError({ code: "NOT_FOUND", message: "That account was not brought in by a data import" });
}

/** Q-06: accepts the account's difference as an explicit legacy-variance line (permission migration:accept_variance, reason required). */
export async function acceptVariance(env: UserActionEnv, input: z.infer<typeof acceptInput>) {
  await requireImportedBilling(env.tx, input.accountId);
  return acceptLegacyVariance(env, { idempotencyKey: input.idempotencyKey, accountId: input.accountId, reason: input.reason, expectedDifference: BigInt(input.expectedDifference) });
}

export const reverseInput = z.object({ varianceId: z.uuid(), reason: z.string().trim().min(5).max(500) });

export async function reverseVariance(env: UserActionEnv, input: z.infer<typeof reverseInput>) {
  if (!(await loadEntitlements(env.tx)).includes("billing")) throw new TRPCError({ code: "NOT_FOUND", message: "Billing is not licensed" });
  const result = await reverseLegacyVariance(env, input);
  return result;
}

export const signOffInput = z.object({ accountIds: z.array(z.uuid()).min(1).max(1000), batchId: z.uuid().optional() });

/** Go-live sign-off: refused for any account that is neither reconciled nor carrying an accepted variance. Idempotent per account. */
export async function signOffAccounts(env: UserActionEnv, input: z.infer<typeof signOffInput>) {
  const { tx } = env;
  const report = await reconciliationReport(tx, { accountIds: input.accountIds });
  if (!report.billingLicensed) throw new TRPCError({ code: "NOT_FOUND", message: "Billing is not licensed, so there is no ledger to reconcile" });
  const found = new Map(report.rows.map((r) => [r.accountId, r]));
  const unknown = input.accountIds.filter((id) => !found.has(id));
  if (unknown.length) throw new TRPCError({ code: "NOT_FOUND", message: `${unknown.length} of these accounts were not brought in by a data import` });
  const blocked = report.rows.filter((r) => r.status === "variance" || r.status === "missing_data");
  if (blocked.length) {
    const lines = blocked.slice(0, 10).map((r) => `${r.accountNumber ?? r.accountId}: ${r.status === "variance" ? `differs from the legacy closing balance by ${r.difference} (minor units); fix the data or accept it as a legacy variance` : r.problem}`);
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: `${blocked.length} account(s) are not reconciled, so they cannot go live: ${lines.join("; ")}` });
  }
  let signedOff = 0;
  for (const r of report.rows) {
    if (r.signedOff) continue;
    const inserted = await tx
      .insert(accountSignoff)
      .values({ organizationId: env.organizationId, accountId: r.accountId, batchId: input.batchId ?? null, status: r.status === "variance_accepted" ? "variance_accepted" : "reconciled", computedClosing: r.computedClosing, legacyClosing: r.legacyClosing!, signedOffByUserId: env.actor.userId })
      .onConflictDoNothing()
      .returning({ id: accountSignoff.id });
    if (!inserted.length) continue;
    signedOff += 1;
    await env.audit({ action: "migration.account_signed_off", subjectType: "account", subjectId: r.accountId, after: { status: r.status, computedClosing: r.computedClosing.toString(), legacyClosing: r.legacyClosing!.toString() } });
  }
  return { signedOff, alreadySignedOff: report.rows.length - signedOff };
}

export interface Readiness {
  billingLicensed: boolean;
  accounts: number;
  reconciled: number;
  varianceAccepted: number;
  /** A difference nobody has accepted, or data missing. */
  unreconciled: number;
  missingData: number;
  noBaselineHeld: number;
  unknownReasonAdjustments: number;
  signedOff: number;
  /** Every account is reconciled or accepted and signed off, and none is held for a baseline. */
  readyForGoLive: boolean;
}

/** Q-06, Q-07, Q-08: where the cutover stands, with the downloadable CSV of every account. */
export async function readiness(tx: Transaction, scope: ScopeInput = {}) {
  const report = await reconciliationReport(tx, scope);
  const rows = report.rows;
  const count = (f: (r: ReconciliationRow) => boolean) => rows.filter(f).length;
  const summary: Readiness = {
    billingLicensed: report.billingLicensed,
    accounts: rows.length,
    reconciled: count((r) => r.status === "reconciled"),
    varianceAccepted: count((r) => r.status === "variance_accepted"),
    unreconciled: count((r) => r.status === "variance" || r.status === "missing_data"),
    missingData: count((r) => r.status === "missing_data"),
    noBaselineHeld: count((r) => r.noBaselineHeld),
    unknownReasonAdjustments: rows.reduce((n, r) => n + r.unknownReasonAdjustments, 0),
    signedOff: count((r) => r.signedOff),
    readyForGoLive: false,
  };
  summary.readyForGoLive = rows.length > 0 && summary.unreconciled === 0 && summary.noBaselineHeld === 0 && summary.signedOff === rows.length;
  const header = ["account", "legacy_id", "customer", "status", "opening_minor", "invoices_minor", "payments_minor", "adjustments_minor", "accepted_variance_minor", "computed_closing_minor", "legacy_closing_minor", "difference_minor", "accepted_by", "accepted_reason", "unknown_reason_adjustments", "no_baseline_held", "signed_off", "problem"];
  const lines = rows.map((r) => {
    const live = r.acceptances.filter((a) => !a.reversed);
    return csvLine([
      safeCell(r.accountNumber ?? ""),
      safeCell(r.legacyId ?? ""),
      safeCell(r.customerName ?? ""),
      r.status,
      csvNumber(r.opening),
      csvNumber(r.invoices),
      csvNumber(r.payments),
      csvNumber(r.adjustments),
      csvNumber(r.variances),
      csvNumber(r.computedClosing),
      csvNumber(r.legacyClosing),
      csvNumber(r.difference),
      live.map((a) => a.acceptedByUserId).join("; "),
      safeCell(live.map((a) => a.reason).join("; ")),
      String(r.unknownReasonAdjustments),
      r.noBaselineHeld ? "yes" : "no",
      r.signedOff ? "yes" : "no",
      safeCell(r.problem ?? ""),
    ]);
  });
  return { summary, csv: `\uFEFF${csvLine(header)}\r\n${lines.map((l) => `${l}\r\n`).join("")}`, fileName: `cutover-readiness${scope.batchId ? `-${scope.batchId.slice(0, 8)}` : ""}.csv` };
}
