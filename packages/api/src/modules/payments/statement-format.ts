import { startOfDayIn } from "@flowless/shared-types";
import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";
import { parseMinor } from "./providers/util";

/*
 * The bank statement file format (P-01, P-07): a CSV whose columns an organization maps in the
 * setting `payments.statement_format` (K-10), never in code. Pure: this file parses text into
 * rows with their problems and does no I/O, so it is unit-tested alone.
 *
 * Format: delimited text (comma, semicolon, tab or pipe), optional BOM, double quotes escape the
 * delimiter, quotes and line breaks inside a field (a doubled quote is a quote), CRLF or LF.
 * `skipLines` lines come first (a bank's title block), then the header when `hasHeader`. A column
 * is named by its header text (case-insensitive) or by its 1-based position. A payment needs a
 * reference (the bank's own, which is what de-duplicates it against the bank API), an amount (one
 * `amount` column, or a `credit` column where blank or zero means "not a payment"), and a date.
 * The account number is the `accountReference` column, or taken from the `narrative` column by
 * `accountPattern` (a regular expression whose first group is the account number).
 */

export const STATEMENT_DATE_FORMATS = ["YYYY-MM-DD", "YYYY/MM/DD", "DD/MM/YYYY", "DD-MM-YYYY", "MM/DD/YYYY", "DD-MMM-YYYY"] as const;
export const MAX_STATEMENT_ROWS = 2000;

const column = z.union([z.string().trim().min(1).max(100), z.number().int().min(1).max(200)]);

export const statementFormatSchema = z.object({
  channel: z.enum(["bank", "card", "mpesa_c2b"]).default("bank"),
  currency: z.string().regex(/^[A-Z]{3}$/).default("KES"),
  delimiter: z.enum([",", ";", "\t", "|"]).default(","),
  hasHeader: z.boolean().default(true),
  skipLines: z.number().int().min(0).max(50).default(0),
  dateFormat: z.enum(STATEMENT_DATE_FORMATS).default("YYYY-MM-DD"),
  columns: z
    .object({
      reference: column.default("Reference"),
      amount: column.optional(),
      credit: column.optional(),
      date: column.default("Date"),
      accountReference: column.optional(),
      narrative: column.optional(),
      payerName: column.optional(),
      payerPhone: column.optional(),
    })
    .default({ reference: "Reference", amount: "Amount", date: "Date", accountReference: "Account" })
    .refine((c) => (c.amount === undefined) !== (c.credit === undefined), "Map either an amount column or a credit column"),
  accountPattern: z.string().max(200).optional(),
});
export type StatementFormat = z.infer<typeof statementFormatSchema>;

/** `payments.statement_format`: how this organization's bank statement CSV maps to payments. */
export const statementFormatSetting = defineSetting<StatementFormat>({
  key: "payments.statement_format",
  module: "payments",
  label: "Bank statement format",
  description: "Delimiter, header, column mapping, date format and channel of the bank statement CSV.",
  schema: statementFormatSchema,
  default: statementFormatSchema.parse({}),
});

/** RFC 4180 style parsing with a chosen delimiter; returns rows of fields with the line each began on. */
export function parseDelimited(text: string, delimiter: string): { line: number; raw: string; fields: string[] }[] {
  const source = text.replace(/^\uFEFF/, "");
  const rows: { line: number; raw: string; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let startLine = 1;
  let startIndex = 0;
  const endRow = (index: number) => {
    fields.push(field);
    const raw = source.slice(startIndex, index).replace(/\r$/, "");
    if (!(fields.length === 1 && fields[0] === "" && raw.trim() === "")) rows.push({ line: startLine, raw, fields });
    fields = [];
    field = "";
    startIndex = index + 1;
    startLine = line;
  };
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else {
        if (ch === "\n") line += 1;
        field += ch;
      }
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === delimiter) {
      fields.push(field);
      field = "";
    } else if (ch === "\n") {
      line += 1;
      endRow(i);
    } else if (ch !== "\r") field += ch;
  }
  if (quoted) throw new Error("The file ends inside a quoted field");
  if (startIndex < source.length || field !== "" || fields.length > 0) endRow(source.length);
  return rows;
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** A statement date, with an optional time after it, in the organization's time zone. Null when it is not a real date. */
export function parseStatementDate(value: string, format: StatementFormat["dateFormat"], timeZone: string): Date | null {
  const text = value.trim();
  const m = /^(\S+?)(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (!m) return null;
  const datePart = m[1]!;
  let y: number, mo: number, d: number;
  const nums = (re: RegExp) => re.exec(datePart)?.slice(1).map(Number);
  if (format === "YYYY-MM-DD" || format === "YYYY/MM/DD") {
    const p = nums(format === "YYYY-MM-DD" ? /^(\d{4})-(\d{1,2})-(\d{1,2})$/ : /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
    if (!p) return null;
    [y, mo, d] = p as [number, number, number];
  } else if (format === "DD/MM/YYYY" || format === "DD-MM-YYYY") {
    const p = nums(format === "DD/MM/YYYY" ? /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/ : /^(\d{1,2})-(\d{1,2})-(\d{4})$/);
    if (!p) return null;
    [d, mo, y] = p as [number, number, number];
  } else if (format === "MM/DD/YYYY") {
    const p = nums(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!p) return null;
    [mo, d, y] = p as [number, number, number];
  } else {
    const p = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(datePart);
    if (!p) return null;
    d = Number(p[1]);
    mo = MONTHS.indexOf(p[2]!.toUpperCase()) + 1;
    y = Number(p[3]);
  }
  if (mo < 1 || mo > 12 || d < 1 || y < 1990 || y > 2200) return null;
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  const iso = `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const hours = m[2] === undefined ? 0 : Number(m[2]);
  const minutes = m[3] === undefined ? 0 : Number(m[3]);
  const seconds = m[4] === undefined ? 0 : Number(m[4]);
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  return new Date(startOfDayIn(iso, timeZone).getTime() + ((hours * 60 + minutes) * 60 + seconds) * 1000);
}

/** "1,234.50" or "KES 1234.5" to minor units; null if it is not a plain non-negative decimal. */
export function parseStatementAmount(value: string): bigint | null {
  const cleaned = value.replace(/[\s,]/g, "").replace(/^[A-Za-z]{3}/, "");
  try {
    return parseMinor(cleaned);
  } catch {
    return null;
  }
}

export interface ParsedStatementRow {
  rowNumber: number;
  raw: string;
  reference: string | null;
  amount: bigint | null;
  currency: string;
  occurredAt: Date | null;
  accountReference: string | null;
  payerName: string | null;
  payerPhone: string | null;
  errors: string[];
  skipReason: string | null;
}

export interface ParsedStatement {
  rows: ParsedStatementRow[];
  /** Problems with the file as a whole (a mapped column that is not in the header). Rows are not read when there are any. */
  fileErrors: string[];
}

/** Reads a statement under a format. Never throws for bad data: problems are reported per row or for the file. */
export function parseStatement(text: string, format: StatementFormat, timeZone: string): ParsedStatement {
  let all;
  try {
    all = parseDelimited(text, format.delimiter);
  } catch (error) {
    return { rows: [], fileErrors: [error instanceof Error ? error.message : "The file could not be read"] };
  }
  all = all.slice(format.skipLines);
  const header = format.hasHeader ? all.shift() : undefined;
  const fileErrors: string[] = [];
  const names = header?.fields.map((f) => f.trim().toLowerCase());
  const indexOf = (label: string, ref: string | number | undefined): number | null => {
    if (ref === undefined) return null;
    if (typeof ref === "number") return ref - 1;
    if (!names) {
      fileErrors.push(`Column "${ref}" (${label}) is named, but the file has no header; map it by position`);
      return null;
    }
    const at = names.indexOf(ref.trim().toLowerCase());
    if (at < 0) fileErrors.push(`Column "${ref}" (${label}) is not in the header`);
    return at < 0 ? null : at;
  };
  const c = format.columns;
  const at = {
    reference: indexOf("reference", c.reference),
    amount: indexOf("amount", c.amount),
    credit: indexOf("credit", c.credit),
    date: indexOf("date", c.date),
    accountReference: indexOf("account", c.accountReference),
    narrative: indexOf("narrative", c.narrative),
    payerName: indexOf("payer name", c.payerName),
    payerPhone: indexOf("payer phone", c.payerPhone),
  };
  let pattern: RegExp | null = null;
  if (format.accountPattern) {
    try {
      pattern = new RegExp(format.accountPattern, "i");
    } catch {
      fileErrors.push("The account pattern is not a valid regular expression");
    }
  }
  if (fileErrors.length) return { rows: [], fileErrors };

  const rows = all.map((r): ParsedStatementRow => {
    const get = (i: number | null) => (i === null ? null : (r.fields[i]?.trim() || null));
    const errors: string[] = [];
    const out: ParsedStatementRow = {
      rowNumber: r.line,
      raw: r.raw.slice(0, 2000),
      reference: get(at.reference),
      amount: null,
      currency: format.currency,
      occurredAt: null,
      accountReference: get(at.accountReference),
      payerName: get(at.payerName),
      payerPhone: get(at.payerPhone),
      errors,
      skipReason: null,
    };
    const amountText = get(at.credit ?? at.amount);
    if (at.credit !== null && (amountText === null || parseStatementAmount(amountText) === 0n)) {
      out.skipReason = "Not a credit";
      return out;
    }
    if (!out.reference) errors.push("The reference is empty");
    else if (out.reference.length > 200) errors.push("The reference is longer than 200 characters");
    if (amountText === null) errors.push("The amount is empty");
    else {
      const amount = parseStatementAmount(amountText);
      if (amount === null) errors.push(`"${amountText}" is not an amount`);
      else if (amount <= 0n) errors.push("The amount must be more than zero");
      else out.amount = amount;
    }
    const dateText = get(at.date);
    if (dateText === null) errors.push("The date is empty");
    else {
      out.occurredAt = parseStatementDate(dateText, format.dateFormat, timeZone);
      if (!out.occurredAt) errors.push(`"${dateText}" is not a ${format.dateFormat} date`);
    }
    if (!out.accountReference && pattern) {
      const narrative = get(at.narrative);
      out.accountReference = (narrative && pattern.exec(narrative)?.[1]?.trim()) || null;
    }
    return out;
  });

  // The same reference twice in one file would record a duplicate of itself: refuse the later line.
  const seen = new Map<string, number>();
  for (const row of rows) {
    if (!row.reference || row.skipReason) continue;
    const first = seen.get(row.reference);
    if (first !== undefined) row.errors.push(`The reference ${row.reference} is repeated (first on line ${first})`);
    else seen.set(row.reference, row.rowNumber);
  }
  return { rows, fileErrors };
}
