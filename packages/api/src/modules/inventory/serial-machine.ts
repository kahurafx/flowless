import type { SerialEventKind, SerialStatus } from "@flowless/shared-types";

/*
 * The life of a serial-tracked unit (I-01), pure. The current status is the newest event's `to`
 * status; this table says which events may follow which status. `install` and `remove` are the
 * Phase 10 N2 moves against service points; the table (and the database check) know them already.
 *
 *   register -> in_store -> issue -> issued -> install -> installed -> remove -> removed
 *   in_store <- return <- issued | removed;  in_store -> transfer -> in_store;  retire from in_store | issued | removed
 */

export const SERIAL_MOVES: Record<SerialEventKind, { from: readonly (SerialStatus | null)[]; to: SerialStatus }> = {
  register: { from: [null], to: "in_store" },
  transfer: { from: ["in_store"], to: "in_store" },
  issue: { from: ["in_store"], to: "issued" },
  return: { from: ["issued", "removed"], to: "in_store" },
  install: { from: ["issued"], to: "installed" },
  remove: { from: ["installed"], to: "removed" },
  retire: { from: ["in_store", "issued", "removed"], to: "retired" },
};

/** The status after `kind` from `status`, or null when that move is not allowed. */
export function nextSerialStatus(status: SerialStatus | null, kind: SerialEventKind): SerialStatus | null {
  const move = SERIAL_MOVES[kind];
  return move.from.includes(status) ? move.to : null;
}

/** Statuses in which the unit still counts as stock the organization holds (valued, and available to issue or return). */
export const HELD_STATUSES: readonly SerialStatus[] = ["in_store", "issued", "removed"];

/** Serials are held trimmed and upper-case: one serial, one unit. */
export const normalizeSerial = (serial: string) => serial.trim().toUpperCase();
