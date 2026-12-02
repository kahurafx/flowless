import { METER_TRANSITIONS, READING_FLAGS, isBlockingFlag, type EligibilityReason, type MeterStatus, type ReadingFlag } from "@flowless/shared-types";
import { formatWhen } from "./dates";
import { isWebAddress } from "./photo-upload";

/*
 * Metering display and form helpers (M-01 to M-12). Pure; the procedures decide.
 */

export const METER_STATUS_LABELS: Record<MeterStatus, string> = {
  procured: "Procured",
  in_stock: "In stock",
  issued: "Issued",
  installed: "Installed",
  tested: "Tested",
  replaced: "Replaced",
  disposed: "Disposed",
};

export const METER_KIND_LABELS = { customer: "Customer", bulk: "Bulk (DMA)", master: "Master (scheme)" } as const;

export const ELIGIBILITY_LABELS: Record<EligibilityReason, string> = {
  eligible: "Eligible",
  consumption_not_billed: "Consumption not billed (status table)",
  no_meter: "No meter installed",
  service_point_not_live: "Service point not live",
};

export const TASK_STATE_LABELS = { to_read: "To read", read: "Read", missed: "Missed" } as const;

export const QUALITY_LABELS = { good: "Good", doubtful: "Doubtful", poor: "Poor" } as const;
export const SOURCE_LABELS = { technician: "Technician", office: "Office", customer: "Customer", import: "Import", estimate: "Estimate" } as const;

/**
 * Statuses the status button offers for a meter. `installed` and `replaced` are reached only by
 * install, remove and replace, and a meter that is installed cannot be moved by status at all
 * (M-01): the table minus those.
 */
export function statusMoves(status: MeterStatus): MeterStatus[] {
  if (status === "installed") return [];
  return METER_TRANSITIONS[status].filter((to) => to !== "installed" && to !== "replaced");
}

/** Where a removed meter can go next (the remove procedure's list). */
export const REMOVE_TARGETS = ["in_stock", "tested", "replaced", "disposed"] as const;

export interface FlagMark {
  code: string;
  label: string;
  blocking: boolean;
}

/** The validation flags of a reading with their wording; an unknown code is blocking, as the API treats it. */
export function flagMarks(flags: readonly string[]): FlagMark[] {
  return flags.map((code) => ({ code, label: (READING_FLAGS as Record<string, { label: string }>)[code]?.label ?? code, blocking: isBlockingFlag(code) }));
}

/** A flagged reading waits for review when a blocking flag is on it and it is still valid and not cleared. */
export const needsReview = (r: { status: string; cleared: boolean }) => r.status === "valid" && !r.cleared;

/** What a reviewer may do to a reading: approve or void one waiting for review, only void another valid one. */
export function reviewActions(r: { status: string; cleared: boolean }, canApprove: boolean): "review" | "void" | null {
  if (!canApprove) return null;
  return needsReview(r) ? "review" : r.status === "valid" ? "void" : null;
}

/** Waiting for review although no check blocks it: a confirming reading, or a customer's that agrees. Approving still clears it. */
export const approvalCaution = (r: { status: string; cleared: boolean; flags: readonly string[] }) => needsReview(r) && !r.flags.some(isBlockingFlag);

/** What the review dialog can do with a reading's photo, from `metering.readings.photo` and whether the image loaded. */
export function photoDisplay(photo: { status: "none" | "pending" } | { status: "uploaded"; url: string }, broken: boolean): "none" | "pending" | "image" | "unshowable" | "no_storage" {
  if (photo.status !== "uploaded") return photo.status;
  if (!isWebAddress(photo.url)) return "no_storage";
  return broken ? "unshowable" : "image";
}

/**
 * Whether the member may send a reading's pending photo from the web. Only for a photo of an office entry: a phone or a
 * customer sends its own under the same id, and a staff upload would take its place. `holder` is the reading that names
 * the photo (this one, or the earlier one it is inherited from); who may add mirrors the file subject `reading`.
 */
export function canSendPendingPhoto(
  holder: { source: string; readerUserId: string | null },
  viewer: { userId: string; canCapture: boolean; canApprove: boolean },
  inherited: boolean,
): boolean {
  if (holder.source !== "office") return false;
  return viewer.canApprove || (!inherited && viewer.canCapture && holder.readerUserId === viewer.userId);
}

/** Office entry: what saving without a photo means, while the rule asks for one (`metering.photos`). Saving stays allowed. */
export const officePhotoWarning = (required: boolean, chosen: boolean): string | null =>
  required && !chosen ? "No photo chosen. You can still save the reading, but it will go to the exception queue as missing a photo." : null;

/** A meter change (install, replace, remove) saved without the photo of its reading(s): the same rule, worded for the change. */
export const boundaryPhotoWarning = (required: boolean, chosen: boolean): string | null =>
  required && !chosen ? "No photo chosen. You can still save the change, but the reading will go to the exception queue as missing a photo." : null;

/**
 * What the review dialog offers for a reading with an open missing-photo item: close it ("resolve", needs `exceptions:resolve`),
 * or say that someone else must ("ask"). Closing is not approving: the reading's billing status is not touched.
 */
export const missingPhotoOffer = (exceptionId: string | null, canResolve: boolean): "resolve" | "ask" | null => (exceptionId === null ? null : canResolve ? "resolve" : "ask");

/** Where the exception queue sends an item that is about a reading, by the item's type (a disagreement's subject is also a reading). */
export function readingExceptionHref(type: string, subject: { kind: string; ref: string }): string | null {
  if (subject.kind !== "reading") return null;
  if (type === "READING_PHOTO_MISSING" || type === "READING_EXCEPTION") return `/metering/readings?reading=${encodeURIComponent(subject.ref)}`;
  return null;
}

/** The URL of the readings page without the `reading` link parameter, other filters kept. */
export function withoutReadingParam(search: string): string {
  const next = new URLSearchParams(search);
  next.delete("reading");
  const text = next.toString();
  return text ? `/metering/readings?${text}` : "/metering/readings";
}

/** A reading the reviewer may confirm as a rollover: it dropped below the last reading and the dial could have wrapped. */
export const canConfirmRollover = (r: { flags: readonly string[]; rolloverConfirmed: boolean }) => !r.rolloverConfirmed && (r.flags as readonly ReadingFlag[]).includes("ROLLOVER_CANDIDATE");

/** A dial typed into a form: whole digits only (decimal dials are not modelled), within the digits the meter has. */
export function parseDial(text: string, digits?: number): { ok: true; value: number } | { ok: false; problem: string } {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return { ok: false, problem: "Enter the dial as whole digits, like 01482" };
  if (digits !== undefined && t.length > digits) return { ok: false, problem: `This meter has ${digits} digits` };
  const n = Number(t);
  return Number.isSafeInteger(n) ? { ok: true, value: n } : { ok: false, problem: "That number is too large" };
}

/** A reading in a picker: the dial and when it was read, in the organization's time zone. */
export const readingChoiceLabel = (r: { value: number; readAt: string }, locale: string, timeZone: string): string => `${r.value} on ${formatWhen(r.readAt, locale, timeZone)}`;

/** Units since the previous reading, or why there are none. */
export function unitsText(r: { units: number | null; previousValue: number | null; flags: readonly string[] }): string {
  if (r.previousValue === null) return "First reading";
  if (r.units === null) return r.flags.includes("ROLLOVER_CANDIDATE") ? "Needs rollover confirmation" : "Below the previous reading";
  return String(r.units);
}
