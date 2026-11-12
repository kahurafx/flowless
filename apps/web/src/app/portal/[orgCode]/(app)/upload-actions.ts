"use server";

import { portalApi, refusal } from "@/data/portal/session";
import { photoProblem } from "@/lib/portal/upload";

/*
 * Photo upload steps for the portal's forms: announce (get a presigned PUT), the browser PUTs the bytes
 * straight to storage, then confirm (storage is checked before the file is believed). Both are safe to repeat
 * with the same id, which is how a retry after a dropped connection works.
 */

const PHOTO_MIME = ["image/jpeg", "image/png", "image/webp", "image/heic"] as const;

export type AnnounceResult = { ok: true; url: string | null; headers: Record<string, string> } | { ok: false; reason: "invalid" | "unauthorized" | "limit" | "unavailable" };

export async function announcePhotoAction(input: { id: string; fileName: string; mimeType: string; sizeBytes: number }): Promise<AnnounceResult> {
  const mimeType = PHOTO_MIME.find((m) => m === input.mimeType);
  if (!mimeType || photoProblem({ type: input.mimeType, size: input.sizeBytes })) return { ok: false, reason: "invalid" };
  try {
    const announced = await (await portalApi()).portal.uploads.announce({ id: input.id, fileName: input.fileName.slice(0, 200) || "photo", mimeType, sizeBytes: input.sizeBytes });
    return { ok: true, url: announced.upload?.url ?? null, headers: announced.upload?.headers ?? {} };
  } catch (error) {
    const { kind } = refusal(error);
    return { ok: false, reason: kind === "unauthorized" ? "unauthorized" : kind === "rate_limited" || kind === "unavailable" ? "limit" : kind === "invalid" ? "invalid" : "unavailable" };
  }
}

export async function confirmPhotoAction(id: string): Promise<{ ok: boolean }> {
  try {
    const confirmed = await (await portalApi()).portal.uploads.confirm({ id });
    return { ok: confirmed.problem === null };
  } catch (error) {
    refusal(error);
    return { ok: false };
  }
}
