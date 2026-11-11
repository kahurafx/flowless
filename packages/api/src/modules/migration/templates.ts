import { IMPORT_ENTITIES, LEGACY_ID_COLUMN, importEntityOrder, type ImportEntity } from "@flowless/shared-types";
import type { EntityLoader, ImportColumn } from "../../kernel/import-loader-registry";
import { normalizeHeader } from "./parse";

/** Q-01: templates and column mapping, both derived from the loader's columns. */

export const LEGACY_ID: ImportColumn = { key: LEGACY_ID_COLUMN, label: "Legacy ID", required: true, description: "The record's id in the old system. Re-importing the same id changes nothing.", example: "C-00123" };

/** The loader's columns with the implicit `legacy_id` first. */
export const templateColumns = (loader: Pick<EntityLoader, "columns">): readonly ImportColumn[] => [LEGACY_ID, ...loader.columns];

export const entityLabel = (entity: ImportEntity) => IMPORT_ENTITIES[importEntityOrder(entity)]!.label;

/** A CSV field, quoted when it holds a delimiter, quote or line break. */
export function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Text that a spreadsheet would run as a formula is defused with a leading apostrophe (reports do the same). */
export const safeCell = (value: string) => (/^[=+\-@\t\r]/.test(value) ? `'${value}` : value);

export const csvLine = (cells: readonly string[]) => cells.map((c) => csvField(c)).join(",");

/** The downloadable template: one header line (UTF-8 with BOM so Excel reads it). */
export function templateCsv(loader: Pick<EntityLoader, "columns">): string {
  return `\uFEFF${csvLine(templateColumns(loader).map((c) => c.key))}\r\n`;
}

/** First guess at the mapping: each template column to the file header with the same key or label, ignoring case and punctuation. */
export function autoMapping(loader: Pick<EntityLoader, "columns">, headers: readonly string[]): Record<string, string> {
  const mapping: Record<string, string> = {};
  for (const column of templateColumns(loader)) {
    const wanted = [normalizeHeader(column.key), normalizeHeader(column.label)];
    const header = headers.find((h) => h !== "" && wanted.includes(normalizeHeader(h)));
    if (header !== undefined) mapping[column.key] = header;
  }
  return mapping;
}

/** The template row for one staged row: each column's cell from the mapped file header, trimmed. */
export function applyMapping(loader: Pick<EntityLoader, "columns">, mapping: Readonly<Record<string, string>>, raw: Readonly<Record<string, string>>): Record<string, string> {
  const row: Record<string, string> = {};
  for (const column of templateColumns(loader)) {
    const header = mapping[column.key];
    row[column.key] = header === undefined ? "" : (raw[header] ?? "").trim();
  }
  return row;
}
