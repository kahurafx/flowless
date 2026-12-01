import { DEFAULT_FILE_LIMITS, FILE_MIME_TYPES, isPhoto, type FileMimeType } from "@flowless/shared-types";

/*
 * Staff uploads through the file service (K-08): announce, PUT the bytes straight to storage with the
 * presigned URL, then confirm so the server checks the size. Announce and confirm are safe to repeat
 * with the same id, which is how a retry works. Pure: the server actions and `fetch` are passed in.
 */

export const isFileMime = (type: string): type is FileMimeType => type !== "text/csv" && (FILE_MIME_TYPES as readonly string[]).includes(type);

export const PHOTO_ACCEPT = FILE_MIME_TYPES.filter(isPhoto).join(",");

/** Many desktop browsers give a HEIC file no type at all: name it from its extension. */
export const withPhotoType = (file: File): File =>
  file.type === "" && /\.hei[cf]$/i.test(file.name) ? new File([file], file.name, { type: "image/heic", lastModified: file.lastModified }) : file;

/** What is wrong with a file chosen as a photo, or null when the file service will take it. */
export function staffPhotoProblem(file: { type: string; size: number }): string | null {
  if (!isFileMime(file.type) || !isPhoto(file.type)) return "Choose a JPEG, PNG, WebP or HEIC photo.";
  if (file.size < 1) return "That file is empty.";
  if (file.size > DEFAULT_FILE_LIMITS.maxBytes) return `A photo can be at most ${DEFAULT_FILE_LIMITS.maxBytes / 1024 / 1024} MB.`;
  return null;
}

/** An address a browser can use. The in-memory development store gives `memory://`, which it cannot. */
export const isWebAddress = (url: string): boolean => /^https?:\/\//i.test(url);

type Answer<T> = { error: string; data?: undefined } | { error: null; data: T };

export interface UploadSteps {
  announce: () => Promise<Answer<{ file: { sizeBytes: number; mimeType: string }; upload: { url: string; headers: Record<string, string> } | null }>>;
  confirm: () => Promise<Answer<{ problem: string | null }>>;
  /** Drops an earlier announcement under this id, so a different file can be sent. Without it such a file is refused. */
  remove?: () => Promise<{ error: string | null }>;
  put?: (url: string, init: { method: "PUT"; headers: Record<string, string>; body: Blob }) => Promise<{ ok: boolean }>;
}

export type UploadResult = { ok: true } | { ok: false; storageUnavailable: boolean; message: string };

const failed = (message: string, storageUnavailable = false): UploadResult => ({ ok: false, storageUnavailable, message });
export const NO_STORAGE = "File storage isn't set up for this environment, so uploads can't be saved.";
const UNFINISHED = "The upload didn't finish. Try again.";

/** Sends one file. Never throws: a dropped connection or a server fault is a result the caller can retry. */
export async function uploadFile(file: Blob, steps: UploadSteps): Promise<UploadResult> {
  const same = (announced: { sizeBytes: number; mimeType: string }) => announced.sizeBytes === file.size && announced.mimeType === file.type;
  try {
    let announced = await steps.announce();
    if (announced.error !== null) return failed(announced.error);
    // The id may already name another file: the service keeps the first announcement's type and size.
    if (!same(announced.data.file)) {
      if (!announced.data.upload) return failed("A different photo is already uploaded under this id.");
      if (!steps.remove) return failed("A different photo was already announced under this id. Choose that same photo.");
      const removed = await steps.remove();
      if (removed.error !== null) return failed(`A different photo was already announced under this id, and it could not be replaced: ${removed.error}`);
      announced = await steps.announce();
      if (announced.error !== null) return failed(announced.error);
    }
    const target = announced.data.upload;
    // No upload address: the bytes are already up.
    if (!target) return { ok: true };
    if (!isWebAddress(target.url)) return failed(NO_STORAGE, true);
    const put = steps.put ?? fetch;
    const sent = await put(target.url, { method: "PUT", headers: target.headers, body: file }).catch(() => null);
    if (!sent?.ok) return failed(UNFINISHED);
    const confirmed = await steps.confirm();
    if (confirmed.error !== null) return failed(confirmed.error);
    return confirmed.data.problem ? failed(confirmed.data.problem) : { ok: true };
  } catch {
    return failed(UNFINISHED);
  }
}
