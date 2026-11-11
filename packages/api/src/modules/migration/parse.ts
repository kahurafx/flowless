import ExcelJS from "exceljs";
import { unzipSync } from "fflate";

/*
 * Reads an uploaded legacy file into plain tables (Q-01): CSV, an Excel workbook (one table per sheet) or a zip of
 * CSV and Excel files (one table per member). Pure: bytes in, tables out, no database. Every cell becomes trimmed
 * text; interpretation is the loader's job.
 */

export interface ParsedRow {
  /** 1-based line (CSV) or row (sheet) in the source; the header is line 1. */
  sourceRow: number;
  cells: string[];
}

export interface ParsedTable {
  /** The sheet or zip member name, empty for a plain CSV. */
  sourceName: string;
  headers: string[];
  rows: ParsedRow[];
}

export type FileKind = "csv" | "xlsx" | "zip";

export const MAX_ROWS_PER_TABLE = 1_000_000;
/** A zip may unpack to at most this much, so a small upload cannot become a huge one. */
export const MAX_UNZIPPED_BYTES = 200 * 1024 * 1024;
export const MAX_ZIP_MEMBERS = 100;

export function fileKindOf(fileName: string): FileKind | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".csv") || lower.endsWith(".txt")) return "csv";
  if (lower.endsWith(".xlsx")) return "xlsx";
  if (lower.endsWith(".zip")) return "zip";
  return null;
}

const clean = (s: string) => s.split("\u0000").join("").trim();

/** Comma, semicolon or tab: whichever the header line uses most outside quotes. */
function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r\n|\n|\r/, 1)[0] ?? "";
  let best = ",";
  let bestCount = 0;
  for (const d of [",", ";", "\t"]) {
    let inQuotes = false;
    let n = 0;
    for (const ch of firstLine) {
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === d && !inQuotes) n++;
    }
    if (n > bestCount) {
      best = d;
      bestCount = n;
    }
  }
  return best;
}

/** RFC 4180 reader: quoted fields may hold the delimiter, quotes ("") and line breaks. Blank lines are skipped. */
export function parseCsvText(text: string): ParsedTable {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const delimiter = detectDelimiter(body);
  const records: { line: number; fields: string[] }[] = [];
  let field = "";
  let fields: string[] = [];
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  let touched = false;
  const endRecord = () => {
    fields.push(field);
    if (touched || fields.length > 1 || fields[0] !== "") records.push({ line: recordLine, fields });
    field = "";
    fields = [];
    touched = false;
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
      touched = true;
    } else if (ch === delimiter) {
      fields.push(field);
      field = "";
      touched = true;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && body[i + 1] === "\n") i++;
      endRecord();
      line++;
      recordLine = line;
    } else field += ch;
  }
  if (field !== "" || fields.length > 0 || touched) endRecord();
  const [head, ...rest] = records;
  if (!head) return { sourceName: "", headers: [], rows: [] };
  const headers = head.fields.map(clean);
  const rows = rest
    .map((r) => ({ sourceRow: r.line, cells: headers.map((_, i) => clean(r.fields[i] ?? "")) }))
    .filter((r) => r.cells.some((c) => c !== ""));
  return { sourceName: "", headers, rows };
}

function cellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  if (typeof value === "object") {
    if ("result" in value) return cellText((value as { result?: ExcelJS.CellValue }).result ?? null);
    if ("richText" in value) return (value.richText as { text: string }[]).map((r) => r.text).join("");
    if ("text" in value) return String((value as { text: unknown }).text ?? "");
    if ("error" in value) return "";
    return "";
  }
  return String(value);
}

/** One table per sheet that has a header row; empty sheets are skipped. */
export async function parseXlsx(bytes: Uint8Array): Promise<ParsedTable[]> {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Buffer.from(bytes) as unknown as ExcelJS.Buffer);
  const tables: ParsedTable[] = [];
  book.eachSheet((sheet) => {
    const width = sheet.actualColumnCount;
    if (sheet.actualRowCount === 0 || width === 0) return;
    const header = sheet.getRow(1);
    const headers: string[] = [];
    for (let c = 1; c <= width; c++) headers.push(clean(cellText(header.getCell(c).value)));
    if (headers.every((h) => h === "")) return;
    const rows: ParsedRow[] = [];
    for (let r = 2; r <= sheet.rowCount; r++) {
      const row = sheet.getRow(r);
      const cells = headers.map((_, i) => clean(cellText(row.getCell(i + 1).value)));
      if (cells.some((c) => c !== "")) rows.push({ sourceRow: r, cells });
    }
    tables.push({ sourceName: sheet.name, headers, rows });
  });
  return tables;
}

/** Tables from a zip of CSV and Excel files; other members and folders' hidden files are ignored. */
export async function parseZip(bytes: Uint8Array): Promise<ParsedTable[]> {
  let total = 0;
  let members = 0;
  const entries = unzipSync(bytes, {
    filter: (file) => {
      if (file.name.endsWith("/") || file.name.split("/").some((p) => p.startsWith(".") || p === "__MACOSX")) return false;
      if (fileKindOf(file.name) === null) return false;
      total += file.originalSize;
      members += 1;
      if (members > MAX_ZIP_MEMBERS) throw new Error(`The zip has more than ${MAX_ZIP_MEMBERS} files`);
      if (total > MAX_UNZIPPED_BYTES) throw new Error(`The zip unpacks to more than ${MAX_UNZIPPED_BYTES / 1024 / 1024} MB`);
      return true;
    },
  });
  const tables: ParsedTable[] = [];
  for (const name of Object.keys(entries).sort()) {
    const data = entries[name]!;
    const kind = fileKindOf(name);
    if (kind === "csv") tables.push({ ...parseCsvText(new TextDecoder("utf-8").decode(data)), sourceName: name });
    else if (kind === "xlsx") for (const t of await parseXlsx(data)) tables.push({ ...t, sourceName: `${name}#${t.sourceName}` });
  }
  return tables;
}

export async function parseUpload(fileName: string, bytes: Uint8Array): Promise<ParsedTable[]> {
  const kind = fileKindOf(fileName);
  if (kind === "csv") return [parseCsvText(new TextDecoder("utf-8").decode(bytes))];
  if (kind === "xlsx") return parseXlsx(bytes);
  if (kind === "zip") return parseZip(bytes);
  throw new Error(`${fileName} is not a CSV, Excel (.xlsx) or zip file`);
}

/** Header normalised for matching: lower case, letters and digits only. */
export const normalizeHeader = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

const stemOf = (name: string) => normalizeHeader(name.split("/").pop()!.replace(/\.(csv|txt|xlsx|zip)$/i, "").replace(/[_\- ]*(part)?[_\- ]*\d+$/i, ""));

/**
 * The names a table might go by when guessing its entity, most specific first: the sheet, the zip member, then the
 * uploaded file ("customers_002.csv" is "customers"; the trailing part number is dropped).
 */
export function candidateStems(fileName: string, sourceName: string): string[] {
  const [member = "", sheet] = sourceName.split("#");
  return [sheet, member, fileName].filter((x): x is string => !!x).map(stemOf);
}
