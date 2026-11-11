import type { ImportRowIssue, ValidateResult } from "./import-loader-registry";

/**
 * Reading one template row for an import loader (Q-01, Q-05, Q-07): required cells, enum values, dates and money,
 * each with a message that names the column and the value. Money is parsed from text to exact minor units (never a
 * float); mapped values are JSON-safe (money as a decimal string of minor units) because staged rows keep them as jsonb.
 */

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_FIRST = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/;

function realDate(y: number, m: number, d: number): string | null {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** `2024-03-31` or day-first `31/03/2024`, as an ISO date; null when it is not a real date. */
export function parseImportDate(raw: string): string | null {
  const iso = ISO_DATE.exec(raw);
  if (iso) return realDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const dm = DAY_FIRST.exec(raw);
  if (dm) return realDate(Number(dm[3]), Number(dm[2]), Number(dm[1]));
  return null;
}

/**
 * Money written in major units ("1,250.50", "82.5", "300") to minor units, exactly. At most `exponent` decimals
 * (a legacy file with more is refused, not rounded). Null when it is not a plain amount.
 */
export function parseMinorUnits(raw: string, exponent = 2): bigint | null {
  const m = /^(-)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/.exec(raw.trim());
  if (!m) return null;
  const decimals = m[3] ?? "";
  if (decimals.length > exponent) return null;
  const whole = BigInt(m[2]!.replace(/,/g, ""));
  const minor = whole * 10n ** BigInt(exponent) + BigInt(decimals.padEnd(exponent, "0") || "0");
  return m[1] ? -minor : minor;
}

/** Reads a template row, collecting every problem so a person fixes the row once. */
export class RowReader {
  readonly errors: ImportRowIssue[] = [];
  constructor(readonly row: Readonly<Record<string, string>>) {}

  fail(column: string | undefined, message: string) {
    this.errors.push(column ? { column, message } : { message });
  }

  /** The trimmed cell, or "" when absent. */
  raw(key: string): string {
    return (this.row[key] ?? "").trim();
  }

  text(key: string, opts: { required?: boolean; max?: number } = {}): string | null {
    const v = this.raw(key);
    if (v === "") {
      if (opts.required) this.fail(key, `${key} is required`);
      return null;
    }
    if (opts.max && v.length > opts.max) {
      this.fail(key, `${key} is longer than ${opts.max} characters`);
      return null;
    }
    return v;
  }

  /** One of `values`, ignoring case and treating spaces and dashes as underscores. */
  choice<T extends string>(key: string, values: readonly T[], opts: { required?: boolean; fallback?: T } = {}): T | null {
    const v = this.raw(key);
    if (v === "") {
      if (opts.fallback !== undefined) return opts.fallback;
      if (opts.required) this.fail(key, `${key} is required; use one of: ${values.join(", ")}`);
      return null;
    }
    const folded = v.toLowerCase().replace(/[\s-]+/g, "_");
    const found = values.find((x) => x === folded);
    if (!found) {
      this.fail(key, `${key} "${v}" is not valid; use one of: ${values.join(", ")}`);
      return null;
    }
    return found;
  }

  date(key: string, opts: { required?: boolean } = {}): string | null {
    const v = this.raw(key);
    if (v === "") {
      if (opts.required) this.fail(key, `${key} is required (a date such as 2024-03-31)`);
      return null;
    }
    const d = parseImportDate(v);
    if (!d) this.fail(key, `${key} "${v}" is not a date; use 2024-03-31 or 31/03/2024`);
    return d;
  }

  /** Money in major units as minor units, or null (with a problem noted when present but wrong, or missing and required). */
  money(key: string, opts: { required?: boolean; allowNegative?: boolean } = {}): bigint | null {
    const v = this.raw(key);
    if (v === "") {
      if (opts.required) this.fail(key, `${key} is required (an amount such as 1250.50)`);
      return null;
    }
    const minor = parseMinorUnits(v);
    if (minor === null) {
      this.fail(key, `${key} "${v}" is not an amount with at most 2 decimals`);
      return null;
    }
    if (minor < 0n && !opts.allowNegative) {
      this.fail(key, `${key} cannot be negative`);
      return null;
    }
    return minor;
  }

  /**
   * An amount given either in major units (`key`, "1,250.50") or exact minor units (`key_minor`, "125050"), signed
   * (positive = the customer owes, where that applies). Both given must agree. Never a float.
   */
  signedAmount(key: string, opts: { required?: boolean } = {}): bigint | null {
    const major = this.raw(key);
    const minor = this.raw(`${key}_minor`);
    let a: bigint | null = null;
    let b: bigint | null = null;
    if (major !== "") {
      a = parseMinorUnits(major);
      if (a === null) this.fail(key, `${key} "${major}" is not an amount with at most 2 decimals`);
    }
    if (minor !== "") {
      if (/^-?\d{1,18}$/.test(minor)) b = BigInt(minor);
      else this.fail(`${key}_minor`, `${key}_minor "${minor}" is not a whole number of minor units`);
    }
    if (a !== null && b !== null && a !== b) {
      this.fail(key, `${key} (${major}) and ${key}_minor (${minor}) disagree`);
      return null;
    }
    const value = a ?? b;
    if (value === null && major === "" && minor === "" && opts.required) this.fail(key, `${key} is required (an amount such as 1250.50, or ${key}_minor in minor units)`);
    return value;
  }

  yesNo(key: string): boolean | null {
    const v = this.raw(key).toLowerCase();
    if (v === "") return null;
    if (["yes", "y", "true", "1"].includes(v)) return true;
    if (["no", "n", "false", "0"].includes(v)) return false;
    this.fail(key, `${key} "${this.raw(key)}" is not yes or no`);
    return null;
  }

  done(mapped: Record<string, unknown>): ValidateResult {
    return this.errors.length ? { ok: false, errors: this.errors } : { ok: true, mapped };
  }
}
