import { IMPORT_ENTITIES, IMPORT_TIERS, currencyExponent, type ImportBatchStatus, type ImportTier } from "@flowless/shared-types";
import { parseAmount } from "./money-input";
import type { Tone } from "./payments-view";

/*
 * The pure part of the Migration screens (Q-01 to Q-10): labels, tones, the file-name guess, the browser-side
 * split of a very large CSV, progress and small formatters. No I/O; the API stays the authority and validates again.
 */

export const BATCH_STATUS_LABELS: Record<ImportBatchStatus, string> = {
  uploading: "Uploading",
  staged: "Files read",
  validated: "Validated",
  dry_run_ready: "Dry run ready",
  committing: "Committing",
  committed: "Committed",
  failed: "Failed",
  rolled_back: "Rolled back",
};

export const BATCH_STATUS_TONES: Record<ImportBatchStatus, Tone> = {
  uploading: "secondary",
  staged: "info",
  validated: "info",
  dry_run_ready: "warning",
  committing: "warning",
  committed: "success",
  failed: "destructive",
  rolled_back: "outline",
};

export const TIER_LABELS: Record<ImportTier, string> = {
  A: "Tier A: opening balances and the last reading",
  B: "Tier B: 12 to 24 months of history",
  C: "Tier C: full history",
};
export const tierOptions = IMPORT_TIERS.map((t) => ({ value: t, label: TIER_LABELS[t] }));

export const entityLabel = (entity: string): string => IMPORT_ENTITIES.find((e) => e.key === entity)?.label ?? entity;
export const entityOptions = IMPORT_ENTITIES.map((e) => ({ value: e.key, label: e.label }));

export type ReconciliationStatusKey = "reconciled" | "variance_accepted" | "variance" | "missing_data";
export const RECON_STATUS_LABELS: Record<ReconciliationStatusKey, string> = {
  reconciled: "Reconciled",
  variance_accepted: "Variance accepted",
  variance: "Difference",
  missing_data: "Data missing",
};
export const RECON_STATUS_TONES: Record<ReconciliationStatusKey, Tone> = { reconciled: "success", variance_accepted: "info", variance: "destructive", missing_data: "warning" };
export const reconStatusOptions = (Object.keys(RECON_STATUS_LABELS) as ReconciliationStatusKey[]).map((k) => ({ value: k, label: RECON_STATUS_LABELS[k] }));
export const reconStatusOf = (value: string | undefined): ReconciliationStatusKey | undefined => (Object.keys(RECON_STATUS_LABELS) as ReconciliationStatusKey[]).find((k) => k === value);

export type ComparisonStatusKey = "matched" | "within_tolerance" | "different" | "missing_flowless" | "missing_legacy";
export const COMPARISON_LABELS: Record<ComparisonStatusKey, string> = {
  matched: "Matches",
  within_tolerance: "Within tolerance",
  different: "Different",
  missing_flowless: "Missing in Flowless",
  missing_legacy: "Missing in legacy",
};
export const COMPARISON_TONES: Record<ComparisonStatusKey, Tone> = { matched: "success", within_tolerance: "info", different: "destructive", missing_flowless: "warning", missing_legacy: "warning" };

/** Why a figure differs, where the report can tell (mirrors the API's reasons). */
export const DIFFERENCE_REASON_LABELS: Record<string, string> = {
  no_baseline: "Held for no baseline reading",
  estimated: "Flowless estimated the units",
  units_differ: "The units differ",
  tariff_difference: "Same units, different tariff result",
  rounding: "Rounding",
  not_billed: "Not billed in Flowless",
  account_not_imported: "Account not imported",
  units_unknown: "Legacy units not given",
};
export const reasonLabel = (reason: string | null): string => (reason === null ? "" : (DIFFERENCE_REASON_LABELS[reason] ?? reason));

export const REPLAY_STATUS_LABELS: Record<string, string> = { reproduced: "Reproduced", differs: "Differs", not_replayable: "Not replayable" };
export const REPLAY_STATUS_TONES: Record<string, Tone> = { reproduced: "success", differs: "destructive", not_replayable: "warning" };

/** Basis points as a percentage ("50" is 0.50 %), the way the API's CSV writes it. */
export const formatBp = (bp: number | null): string => (bp === null ? "" : `${bp < 0 ? "-" : ""}${Math.floor(Math.abs(bp) / 100)}.${String(Math.abs(bp) % 100).padStart(2, "0")} %`);

/* ---------- uploading ---------- */

/** What the server accepts, by extension; the file service wants a MIME type from its list. */
export const UPLOAD_ACCEPT = ".csv,.xlsx,.zip";
export function mimeOf(fileName: string): "text/csv" | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" | "application/zip" | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (lower.endsWith(".zip")) return "application/zip";
  return null;
}

/** The service's limit per file (50 MB): a larger CSV is split in the browser. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const SPLIT_TARGET_BYTES = 40 * 1024 * 1024;
export const MAX_FILES_PER_BATCH = 200;

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

/**
 * The entity a file name suggests, the way staging guesses: `customers_002.csv` is customers (part 2).
 * Spreadsheets and zips are read by sheet and member name on the server, so a name that says nothing returns null.
 */
export function guessEntity(fileName: string): string | null {
  const base = normalize(fileName.replace(/\.[^.]+$/, "")).replace(/_?(part_?)?\d+$/, "");
  for (const e of IMPORT_ENTITIES) if (base === e.key || base === normalize(e.label) || base.endsWith(`_${e.key}`) || base.startsWith(`${e.key}_`)) return e.key;
  return null;
}

/** Splits CSV text into records at line ends outside quotes; an empty tail is dropped. */
export function csvRecords(text: string): string[] {
  const records: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) quoted = !quoted;
    else if (!quoted && (c === 10 || (c === 13 && text.charCodeAt(i + 1) !== 10))) {
      records.push(text.slice(start, i));
      start = i + 1;
    } else if (!quoted && c === 13) {
      records.push(text.slice(start, i));
      i += 1;
      start = i + 1;
    }
  }
  if (start < text.length) records.push(text.slice(start));
  return records;
}

/**
 * Cuts a large CSV into parts under `targetBytes` (counted in characters, which is close enough for the margin
 * below the limit). Each part repeats the header and ends on a whole record, so a quoted line break is never
 * cut; staging reads the numbered parts of one table in file-name order.
 */
export function splitCsv(text: string, targetBytes: number): string[] {
  const bom = text.charCodeAt(0) === 0xfeff ? "﻿" : "";
  const records = csvRecords(bom ? text.slice(1) : text);
  const header = records[0];
  if (header === undefined) return [];
  const parts: string[] = [];
  let current: string[] = [];
  let size = 0;
  const flush = () => {
    if (current.length) parts.push(`${bom}${header}\r\n${current.join("\r\n")}\r\n`);
    current = [];
    size = 0;
  };
  for (const record of records.slice(1)) {
    if (size + record.length + 2 > targetBytes && current.length) flush();
    current.push(record);
    size += record.length + 2;
  }
  flush();
  return parts.length ? parts : [`${bom}${header}\r\n`];
}

/** `customers.csv` and part 3 is `customers_003.csv`. */
export const partName = (fileName: string, part: number): string => {
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  return `${stem.replace(/_\d+$/, "")}_${String(part).padStart(3, "0")}${dot > 0 ? fileName.slice(dot) : ""}`;
};

/* ---------- the commit ---------- */

/** Rows dealt with so far (committed, skipped as already imported, failed) against the rows to commit. */
export function commitProgress(counts: readonly { total: number; errors: number; committed: number; skipped: number; failed: number }[]): { done: number; total: number; percent: number } {
  const total = counts.reduce((n, c) => n + c.total - c.errors, 0);
  const done = counts.reduce((n, c) => n + c.committed + c.skipped + c.failed, 0);
  return { done, total, percent: total === 0 ? 0 : Math.min(100, Math.floor((done * 100) / total)) };
}

/** A short line for the batch's next step, by state and permission. */
export function nextStep(status: ImportBatchStatus, can: { run: boolean; rollback: boolean }, errors: number): string {
  if (status === "uploading") return can.run ? "Add the files, then read them." : "Waiting for files.";
  if (status === "staged") return can.run ? "Check the column mapping, then validate." : "Waiting for validation.";
  if (status === "validated") return can.run ? "Run the dry run to see what a commit would do." : "Waiting for the dry run.";
  if (status === "dry_run_ready") return errors > 0 ? `${errors} row${errors === 1 ? "" : "s"} have errors. Fix the files, or commit the rest and leave those out.` : "Nothing is written until you commit.";
  if (status === "committing") return "Committing in chunks. This page refreshes by itself.";
  if (status === "failed") return can.run ? "The commit stopped. Resume it, or roll the batch back." : "The commit stopped.";
  if (status === "committed") return can.rollback ? "Committed. A rollback removes only what this batch created, or says why it cannot." : "Committed.";
  return "Rolled back.";
}

/* ---------- money in the forms ---------- */

/** A signed amount typed in major units ("-12.50") as minor units, or null; zero is allowed. */
export function parseSignedAmount(text: string, currency: string): bigint | null {
  const trimmed = text.trim();
  const negative = trimmed.startsWith("-");
  const minor = parseAmount(negative || trimmed.startsWith("+") ? trimmed.slice(1) : trimmed, currency, { allowZero: true });
  if (minor === null) return null;
  return negative ? -minor : minor;
}

/** Minor units as the text a signed input holds ("-1250" in KES is "-12.50"). */
export function signedAmountText(minor: bigint, currency: string): string {
  const exponent = currencyExponent(currency);
  const negative = minor < 0n;
  const digits = (negative ? -minor : minor).toString().padStart(exponent + 1, "0");
  const text = exponent === 0 ? digits : `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
  return negative ? `-${text}` : text;
}

/** The first number of a month's CSV name, e.g. `parallel-run-2024-07.csv`. */
export const periodOf = (value: string | undefined): string | undefined => (value && /^\d{4}-(0[1-9]|1[0-2])$/.test(value) ? value : undefined);

/** A mapping with empty choices left out, ready for `setMapping`. */
export const cleanMapping = (mapping: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(mapping).filter(([, header]) => header !== ""));

/** A tolerance typed in the form: digits for minor units, a whole number of basis points. */
export function parseTolerance(input: { toleranceMinor: string; toleranceBp: string; roundingMinor: string }): { toleranceMinor: string; toleranceBp: number; roundingMinor: string } | string {
  const digits = (text: string) => /^\d{1,15}$/.test(text.trim());
  if (!digits(input.toleranceMinor)) return "Give the amount tolerance in minor units, like 100";
  if (!digits(input.roundingMinor)) return "Give the rounding limit in minor units, like 100";
  const bp = input.toleranceBp.trim();
  if (!/^\d{1,5}$/.test(bp) || Number(bp) > 10_000) return "Give the percentage tolerance in basis points from 0 to 10000 (50 is 0.5 %)";
  return { toleranceMinor: input.toleranceMinor.trim(), toleranceBp: Number(bp), roundingMinor: input.roundingMinor.trim() };
}
