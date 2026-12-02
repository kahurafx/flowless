"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { useMintedId } from "@/components/accounts/reason-form";
import { boundaryPhotoWarning } from "@/lib/metering-view";
import { PhotoField } from "../readings/photo-field";
import { sendReadingPhoto } from "../readings/reading-photo-upload";

/**
 * M-04, M-07: the optional photo of one boundary reading of a meter change (initial, final). The reading id and the photo id are
 * minted in the browser, so the photo can be uploaded against the reading the change creates, and a retried submit replays.
 */
export function useBoundaryPhoto(key: string, label: string) {
  const [readingId, mintReading] = useMintedId();
  const [fileId, mintFile] = useMintedId();
  const [file, setFile] = useState<File | null>(null);
  return {
    key,
    label,
    readingId,
    fileId,
    file,
    setFile,
    /** The ids to send with the boundary reading: the photo id only when a photo was chosen. */
    ids: () => ({ id: readingId, ...(file ? { photoFileId: fileId } : {}) }),
    reset: () => {
      mintReading();
      mintFile();
      setFile(null);
    },
  };
}
export type BoundaryPhoto = ReturnType<typeof useBoundaryPhoto>;

/** What the server holds for each boundary reading after the change: its reading id and the photo id it names, if any. */
export type HeldPhotos = Record<string, { readingId: string; photoFileId: string | null } | null>;
const holds = (held: HeldPhotos, p: { key: string; fileId: string }) => held[p.key]?.photoFileId === p.fileId;

/**
 * Uploads the chosen photos of a saved meter change, those not sent yet. A photo cannot be attached to a reading the server
 * already holds without it (a replayed submit keeps the first call's reading). Returns what is now sent and what to tell.
 */
export async function sendBoundaryPhotos(photos: readonly BoundaryPhoto[], held: HeldPhotos, sent: readonly string[], canApprove: boolean): Promise<{ sent: string[]; error: string | null }> {
  const done = [...sent];
  const problems: string[] = [];
  for (const p of photos) {
    if (!p.file || done.includes(p.key)) continue;
    const mine = held[p.key];
    if (!mine || !holds(held, p)) {
      problems.push(`The ${p.label} was already saved without a photo, so this one cannot be attached to it. It is in the exception queue if a photo is required.`);
      continue;
    }
    // Replacing an earlier announcement removes it, which only an approver may do.
    const result = await sendReadingPhoto(p.file, { fileId: p.fileId, readingId: mine.readingId }, canApprove);
    if (result.ok) done.push(p.key);
    else problems.push(`The photo of the ${p.label} was not uploaded. ${result.message}`);
  }
  if (problems.length === 0) return { sent: done, error: null };
  return { sent: done, error: `The meter change is saved, but ${problems.join(" ")} Choose the photo again and press Upload photo here, or add it later from View on the reading.` };
}

/** True when a chosen photo can still be uploaded: not sent, and the server's reading names it. */
export const photoPending = (p: BoundaryPhoto, held: HeldPhotos, sent: readonly string[]) => p.file !== null && !sent.includes(p.key) && holds(held, p);

export function BoundaryPhotoField({ photo, required, saved }: { photo: BoundaryPhoto; required: boolean; saved: HeldPhotos | null }) {
  const id = `${photo.key}-photo`;
  const warning = saved ? null : boundaryPhotoWarning(required, photo.file !== null);
  return (
    <div className="grid gap-1.5">
      <PhotoField id={id} label={`Photo of the ${photo.label} (optional)`} onChange={photo.setFile} {...(warning ? { describedBy: `${id}-warning` } : {})} />
      {warning && (
        <p id={`${id}-warning`} role="status" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
          {warning}
        </p>
      )}
    </div>
  );
}

/**
 * The life of a meter change with photos: saved first (the answer names what the server holds), then the photos are sent, and a
 * failed upload leaves the change saved and the dialog open for a retry of the photos alone. The page is refreshed only when the
 * dialog closes: refreshing earlier could remove the button that owns the dialog (an installed meter loses Install).
 */
export function useMeterChangePhotos(photos: readonly BoundaryPhoto[], canApprove: boolean) {
  const router = useRouter();
  const [saved, setSaved] = useState<HeldPhotos | null>(null);
  const [sent, setSent] = useState<string[]>([]);
  const changed = useRef(false);
  const lost = saved !== null && photos.some((p) => p.file !== null && !sent.includes(p.key) && !holds(saved, p));
  return {
    saved,
    sent,
    lost,
    reopen: () => {
      setSaved(null);
      setSent([]);
      changed.current = false;
      for (const p of photos) p.reset();
    },
    closed: () => {
      if (changed.current) router.refresh();
    },
    /** A photo field is shown until its photo is sent, and not for a reading the server already holds without one. */
    shows: (p: BoundaryPhoto) => !sent.includes(p.key) && (saved === null || holds(saved, p)),
    canUpload: saved !== null && photos.some((p) => photoPending(p, saved, sent)),
    /** Records what the saved change holds, then sends the photos. Returns the dialog's outcome. */
    finish: async (held: HeldPhotos) => {
      setSaved(held);
      changed.current = true;
      const result = await sendBoundaryPhotos(photos, held, sent, canApprove);
      setSent(result.sent);
      return { error: result.error };
    },
  };
}
