import { periodIndex, spanCharge, type TariffVersion } from "@flowless/billing-engine";
import type { Transaction } from "@flowless/db";
import { bandsFor } from "@flowless/shared-types";
import { z } from "zod";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { accountRefsById } from "../accounts";
import { billingPolicySetting, importedInvoices, type ImportedInvoice, type ImportedInvoiceLine } from "../billing";
import { chargeItemAmountInForce, tariffVersionWithSiblings } from "../tariffs";
import { importedAccounts, scopeInput, type ScopeInput } from "./reconciliation";

/*
 * Replay verification (NF-61, Phase 8 M6): re-prices migrated invoices with the pure billing engine and compares the
 * result with what the legacy system charged. It is the Tier B/C check that the engine reproduces legacy.
 *
 * Sandbox: nothing is written. Imported invoices come from Billing's published `importedInvoices`, the tariff
 * versions they cite from Tariffs' published reads (`tariffVersionWithSiblings`, `chargeItemAmountInForce`), and the
 * arithmetic is `@flowless/billing-engine`'s `spanCharge`. No ledger, document, exception, event or audit row is made,
 * so running it again changes nothing.
 *
 * What is priced again: consumption lines that cite a tariff version (units priced with every version of that tariff
 * in force over the invoice's months, at the organization's tier scaling) and lines that cite a charge item (the
 * amount in force at the issue date, times the quantity or the months of the period). Any other line is carried at the
 * legacy amount and the report says so. Nothing assumes bands above 300 units a month (OQ-1 is unresolved): an invoice
 * that is not reproduced is a difference, and one whose units reach beyond 300 a month is marked so a person can tell
 * a wrong band from a wrong reading.
 */

/** Monthly units above which the reference tariff's bands are unconfirmed (OQ-1). */
export const UNCONFIRMED_ABOVE_UNITS_PER_MONTH = 300;

export const REPLAY_STATUSES = ["reproduced", "differs", "not_replayable"] as const;
export type ReplayStatus = (typeof REPLAY_STATUSES)[number];

export interface ReplayLine {
  position: number;
  lineType: string;
  description: string;
  legacyAmount: bigint;
  /** What the engine (or the amount in force) gives; null when the line is carried or cannot be priced again. */
  recomputedAmount: bigint | null;
  basis: "recomputed" | "carried" | "not_replayable";
  note: string | null;
  /** The recomputation prices units beyond the confirmed bands (OQ-1). */
  unconfirmedBands: boolean;
}

export interface ReplayInvoice {
  documentId: string;
  number: string;
  legacyInvoiceId: string | null;
  accountId: string;
  accountNumber: string | null;
  issuedOn: string;
  legacyTotal: bigint;
  /** Recomputed lines plus carried lines. */
  recomputedTotal: bigint;
  /** Recomputed less legacy. */
  difference: bigint;
  status: ReplayStatus;
  unconfirmedBands: boolean;
  lines: ReplayLine[];
}

export interface ReplayReport {
  billingLicensed: boolean;
  summary: {
    invoices: number;
    reproduced: number;
    differs: number;
    notReplayable: number;
    differsWithUnconfirmedBands: number;
    legacyTotal: bigint;
    recomputedTotal: bigint;
    netDifference: bigint;
  };
  invoices: ReplayInvoice[];
}

export const replayInput = scopeInput.extend({ onlyDifferences: z.boolean().default(false), limit: z.number().int().min(1).max(5000).default(2000) });
export type ReplayInput = z.input<typeof replayInput>;

const monthOf = (date: string) => date.slice(0, 7);

/** The months an invoice covers as an engine span: periods `from + 1 .. to`. A document with no period is one month, the issue month. */
export function spanOf(invoice: Pick<ImportedInvoice, "issuedOn" | "periodFrom" | "periodTo">): { from: number; to: number } {
  const last = periodIndex(monthOf(invoice.periodTo ?? invoice.issuedOn));
  const first = periodIndex(monthOf(invoice.periodFrom ?? invoice.periodTo ?? invoice.issuedOn));
  return { from: Math.min(first, last) - 1, to: last };
}

/** Pure: units priced over a span with the versions of a tariff; undefined when a month has no version in force. */
export function priceUnits(units: number, span: { from: number; to: number }, versions: readonly TariffVersion[], scaling: "by_period" | "none") {
  return spanCharge(units, span.from, span.to, versions, scaling);
}

const wholeUnits = (text: string | null): number | null => {
  if (text === null) return null;
  const m = /^(\d+)(?:\.0+)?$/.exec(text.trim());
  return m ? Number(m[1]) : null;
};

type Tariffs = Awaited<ReturnType<typeof tariffVersionWithSiblings>>;

async function replayLine(tx: Transaction, organizationId: string, invoice: ImportedInvoice, line: ImportedInvoiceLine, scaling: "by_period" | "none", cache: Map<string, Tariffs>): Promise<ReplayLine> {
  const base = { position: line.position, lineType: line.lineType, description: line.description, legacyAmount: line.amount };
  const span = spanOf(invoice);
  const months = span.to - span.from;
  if (line.lineType === "consumption") {
    if (!line.tariffVersionId) return { ...base, recomputedAmount: null, basis: "not_replayable", note: "The line cites no tariff version", unconfirmedBands: false };
    const units = wholeUnits(line.quantity);
    if (units === null) return { ...base, recomputedAmount: null, basis: "not_replayable", note: `Quantity ${line.quantity ?? "(none)"} is not a whole number of units, which the engine prices`, unconfirmedBands: false };
    let tariffs = cache.get(line.tariffVersionId);
    if (tariffs === undefined) {
      tariffs = await tariffVersionWithSiblings(tx, organizationId, line.tariffVersionId);
      cache.set(line.tariffVersionId, tariffs);
    }
    if (!tariffs) return { ...base, recomputedAmount: null, basis: "not_replayable", note: "The cited tariff version no longer exists", unconfirmedBands: false };
    if (tariffs.type === "flat_rate") return { ...base, recomputedAmount: null, basis: "not_replayable", note: "Flat-rate tariffs are not priced by the engine yet", unconfirmedBands: false };
    const versions: TariffVersion[] = tariffs.versions.map((v) => ({ id: v.id, from: monthOf(v.effectiveFrom), standing: 0n, bands: bandsFor(v.content).map((b) => ({ upTo: b.to, rate: b.rate })) }));
    const priced = priceUnits(units, span, versions, scaling);
    if (!priced) return { ...base, recomputedAmount: null, basis: "not_replayable", note: "No tariff version of the cited tariff was in force for every month of the invoice", unconfirmedBands: false };
    const note = priced.versions.length === 1 && priced.versions[0] === line.tariffVersionId ? null : "Priced with the version in force for the period, not the one the legacy invoice cites";
    return { ...base, recomputedAmount: priced.amount, basis: "recomputed", note, unconfirmedBands: units > UNCONFIRMED_ABOVE_UNITS_PER_MONTH * months };
  }
  if (line.chargeItemId) {
    const amount = await chargeItemAmountInForce(tx, organizationId, line.chargeItemId, invoice.issuedOn);
    if (!amount) return { ...base, recomputedAmount: null, basis: "not_replayable", note: "No amount of the cited charge item was in force at the issue date", unconfirmedBands: false };
    const qty = line.quantity === null ? BigInt(months) : (wholeUnits(line.quantity) === null ? null : BigInt(wholeUnits(line.quantity)!));
    if (qty === null) return { ...base, recomputedAmount: null, basis: "not_replayable", note: "Quantity is not a whole number", unconfirmedBands: false };
    return { ...base, recomputedAmount: amount.amount * qty, basis: "recomputed", note: null, unconfirmedBands: false };
  }
  return { ...base, recomputedAmount: null, basis: "carried", note: "No tariff or charge item cited: carried at the legacy amount", unconfirmedBands: false };
}

/** Pure: totals and status of one invoice from its replayed lines. */
export function judge(legacyTotal: bigint, lines: readonly ReplayLine[]): { recomputedTotal: bigint; difference: bigint; status: ReplayStatus; unconfirmedBands: boolean } {
  const recomputedTotal = lines.reduce((s, l) => s + (l.recomputedAmount ?? l.legacyAmount), 0n);
  const difference = recomputedTotal - legacyTotal;
  const partial = lines.some((l) => l.basis === "not_replayable");
  const status: ReplayStatus = difference !== 0n ? "differs" : partial ? "not_replayable" : "reproduced";
  return { recomputedTotal, difference, status, unconfirmedBands: lines.some((l) => l.unconfirmedBands) };
}

/** NF-61: replays the imported invoices of the scope. Reads only; see the file comment. */
export async function replayVerification(tx: Transaction, organizationId: string, input: ReplayInput = {}): Promise<ReplayReport> {
  const parsed = replayInput.parse(input);
  const empty: ReplayReport = { billingLicensed: false, summary: { invoices: 0, reproduced: 0, differs: 0, notReplayable: 0, differsWithUnconfirmedBands: 0, legacyTotal: 0n, recomputedTotal: 0n, netDifference: 0n }, invoices: [] };
  const licensed = await loadEntitlements(tx);
  if (!licensed.includes("billing") || !licensed.includes("tariffs")) return empty;
  const scope: ScopeInput = { ...(parsed.batchId ? { batchId: parsed.batchId } : {}), ...(parsed.accountIds ? { accountIds: parsed.accountIds } : {}) };
  const accounts = await importedAccounts(tx, scope);
  const ids = [...accounts.keys()];
  const [documents, refs, policy] = await Promise.all([importedInvoices(tx, { accountIds: ids }), accountRefsById(tx, ids), readSetting(tx, billingPolicySetting)]);
  const cache = new Map<string, Tariffs>();
  const report: ReplayReport = { ...empty, billingLicensed: true };
  const out: ReplayInvoice[] = [];
  for (const doc of documents) {
    const lines: ReplayLine[] = [];
    for (const line of doc.lines) lines.push(await replayLine(tx, organizationId, doc, line, policy.value.tierScaling, cache));
    const verdict = judge(doc.total, lines);
    const s = report.summary;
    s.invoices += 1;
    s.legacyTotal += doc.total;
    s.recomputedTotal += verdict.recomputedTotal;
    s.netDifference += verdict.difference;
    if (verdict.status === "reproduced") s.reproduced += 1;
    else if (verdict.status === "differs") {
      s.differs += 1;
      if (verdict.unconfirmedBands) s.differsWithUnconfirmedBands += 1;
    } else s.notReplayable += 1;
    if (parsed.onlyDifferences && verdict.status === "reproduced") continue;
    if (out.length < parsed.limit) out.push({ documentId: doc.documentId, number: doc.number, legacyInvoiceId: doc.legacyInvoiceId, accountId: doc.accountId, accountNumber: refs.get(doc.accountId)?.number ?? null, issuedOn: doc.issuedOn, legacyTotal: doc.total, ...verdict, lines });
  }
  report.invoices = out;
  return report;
}
