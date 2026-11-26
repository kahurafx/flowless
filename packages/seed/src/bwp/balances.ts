/*
 * The BWP legacy "account balances" report: parser and account-number repair. Pure, no I/O.
 * The file is real personal data: errors here name a line number, never a cell.
 *
 * Layout: "Scheme:,NAME", "Zone:,", ",<ZONE>", "Route,<ROUTE>", then rows
 * `account,,name,category,status,phone,balance`, then `,,RT Total:,<ROUTE>,,,sum` and a zone total.
 * A positive balance is owed by the customer, a negative one is credit.
 */

export interface SourceRow {
  line: number;
  route: string;
  /** The account number exactly as the file has it (possibly mangled by a spreadsheet). */
  rawAccount: string;
  name: string;
  category: string;
  status: string;
  phone: string;
  balanceMinor: bigint;
}

export interface RepairedRow extends SourceRow {
  number: string;
}

export interface Change {
  route: string;
  raw: string;
  repaired: string;
  action: "repaired" | "duplicate_renumbered" | "excluded";
}

/** RFC 4180 records (quoted fields, doubled quotes, CRLF), with a BOM removed. */
export function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (input[i + 1] === '"') {
        field += '"';
        i += 1;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && input[i + 1] === "\n") i += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || record.length) records.push([...record, field]);
  return records;
}

/** Major units with at most 2 decimals to minor units, exactly; null when it is not such an amount. */
export function toMinor(text: string): bigint | null {
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!m) return null;
  const value = BigInt(m[2]!) * 100n + BigInt((m[3] ?? "").padEnd(2, "0"));
  return m[1] ? -value : value;
}

export function fromMinor(value: bigint): string {
  const abs = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

/** Reads the report and checks every route's rows add up to the file's own route total. */
export function parseBalances(text: string): SourceRow[] {
  const rows: SourceRow[] = [];
  const sums = new Map<string, bigint>();
  const totals = new Map<string, bigint>();
  let route: string | null = null;
  parseCsv(text).forEach((cells, index) => {
    const line = index + 1;
    const [first = "", second = "", third = "", fourth = "", fifth = "", sixth = "", seventh = ""] = cells.map((c) => c.trim());
    if (first === "Route") {
      route = second;
      if (!route) throw new Error(`Balances file line ${line}: a route without a name`);
      return;
    }
    if (third === "RT Total:") {
      const total = toMinor(seventh);
      if (total === null) throw new Error(`Balances file line ${line}: the route total is not an amount`);
      // The total row may cut a long route name short, so it closes the route it follows.
      if (!route || !route.startsWith(fourth)) throw new Error(`Balances file line ${line}: a route total that does not follow its route`);
      totals.set(route, total);
      return;
    }
    // Headers, zone and scheme totals and the print date have no account or no status.
    if (!first || !fifth || cells.length < 7) return;
    if (!route) throw new Error(`Balances file line ${line}: an account before any route`);
    const balanceMinor = toMinor(seventh);
    if (balanceMinor === null) throw new Error(`Balances file line ${line}: the balance is not an amount`);
    rows.push({ line, route, rawAccount: first, name: third.replace(/\s+/g, " "), category: fourth, status: fifth, phone: sixth, balanceMinor });
    sums.set(route, (sums.get(route) ?? 0n) + balanceMinor);
  });
  if (rows.length === 0) throw new Error("Balances file: no account rows found");
  for (const [name, sum] of sums) {
    const total = totals.get(name);
    if (total === undefined) throw new Error(`Balances file: route ${name} has no "RT Total:" row`);
    if (total !== sum) throw new Error(`Balances file: route ${name} adds up to ${fromMinor(sum)} but its total row says ${fromMinor(total)}`);
  }
  return rows;
}

/** `70012.0B` is `70012B`, `70012.0M34` is `70012M34`, `70012.0000000` is `70012`; anything else is only upper-cased. */
export function repairNumber(raw: string): string {
  const value = raw.trim().toUpperCase();
  const m = /^([1-9]\d*)\.0+((?:[A-Z]\d*)?)$/.exec(value);
  return m ? `${m[1]}${m[2]}` : value;
}

/** A number the seed can trust: digits (at most 5), optionally a letter and more digits. */
const USABLE = /^[1-9]\d{0,4}(?:[A-Z]\d*)?$/;

/**
 * Repairs every account number of the file. Values that cannot be read with confidence are left out and reported.
 * A number used twice keeps the first row (file order); later rows get `-2`, `-3`, ...
 */
export function repairNumbers(rows: readonly SourceRow[]): { rows: RepairedRow[]; changes: Change[] } {
  const out: RepairedRow[] = [];
  const changes: Change[] = [];
  const seen = new Map<string, number>();
  for (const row of rows) {
    const base = repairNumber(row.rawAccount);
    if (!USABLE.test(base)) {
      // A cell without a digit pattern may be free text (a name), so it is not copied into the report.
      const raw = /[A-Z]{2}|\s/i.test(row.rawAccount) ? "(text)" : row.rawAccount;
      changes.push({ route: row.route, raw, repaired: "", action: "excluded" });
      continue;
    }
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const number = count === 1 ? base : `${base}-${count}`;
    if (count > 1) changes.push({ route: row.route, raw: row.rawAccount, repaired: number, action: "duplicate_renumbered" });
    else if (number !== row.rawAccount) changes.push({ route: row.route, raw: row.rawAccount, repaired: number, action: "repaired" });
    out.push({ ...row, number });
  }
  return { rows: out, changes };
}
