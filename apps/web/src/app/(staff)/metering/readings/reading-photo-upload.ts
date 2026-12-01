import { isFileMime, uploadFile, type UploadResult } from "@/lib/photo-upload";
import { announceReadingPhotoAction, confirmReadingPhotoAction, removeReadingPhotoAction } from "../actions";

/**
 * Sends a chosen photo as the evidence of a reading, under the file id the reading names. `replace` lets a different file
 * take over an unfinished announcement of the same id: only where this browser made that announcement.
 */
export async function sendReadingPhoto(file: File, ids: { fileId: string; readingId: string }, replace = false): Promise<UploadResult> {
  const mimeType = file.type;
  if (!isFileMime(mimeType)) return { ok: false, storageUnavailable: false, message: "Choose a photo." };
  return uploadFile(file, {
    announce: () => announceReadingPhotoAction({ id: ids.fileId, readingId: ids.readingId, fileName: file.name, mimeType, sizeBytes: file.size, capturedAt: new Date(file.lastModified).toISOString() }),
    confirm: () => confirmReadingPhotoAction(ids.fileId),
    ...(replace ? { remove: () => removeReadingPhotoAction(ids.fileId) } : {}),
  });
}
