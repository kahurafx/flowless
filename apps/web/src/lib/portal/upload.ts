import type { Key } from "./i18n";

/** What the API accepts as a customer photo (`uploads.announce`): these types, up to 8 MB. */
export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/heic"] as const;
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

/** The dictionary key naming what is wrong with a chosen file, or null when it can be sent. */
export function photoProblem(file: { type: string; size: number }): Key | null {
  if (!(PHOTO_TYPES as readonly string[]).includes(file.type)) return "upload.notPhoto";
  if (file.size < 1) return "upload.notPhoto";
  if (file.size > MAX_PHOTO_BYTES) return "upload.tooBig";
  return null;
}

/**
 * Whether a reading form needs a dial photo (M-04): a bill dispute always does (M-11), a reading on its own when the
 * meter's row says so (`photoRequired`, the organization's rule). The server accepts a reading without one, so this is
 * the forms' rule only. Unknown means needed.
 */
export const photoNeeded = (dispute: boolean, meter: { photoRequired: boolean } | undefined): boolean => dispute || (meter?.photoRequired ?? true);

/** An upload address the browser can PUT to. The in-memory development store gives `memory://`, which it cannot. */
export const isUploadable = (url: string): boolean => /^https?:\/\//i.test(url);
