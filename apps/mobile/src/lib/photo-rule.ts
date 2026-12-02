import { JOB_DIAL_PHOTO_KINDS } from "@flowless/shared-types";

/**
 * The organization's reading photo rule (`metering.photos`, M-04) as the phone applies it: the forms require the
 * photo; the server never refuses a reading without one (it raises an exception), so visits already queued still
 * sync. The last value pulled is kept for offline use, and a phone that has never read it asks for the photo.
 */
export type ReadingRule = { id: "photos"; required: boolean };

export const photoRuleRequired = (stored: readonly ReadingRule[]): boolean => stored.find((r) => r.id === "photos")?.required ?? true;

/** Reads the rule from the server. A failed read keeps the value the phone already has. */
export async function readPhotoRule(read: () => Promise<{ required: boolean }>): Promise<((current: ReadingRule[]) => ReadingRule[])> {
  try {
    const { required } = await read();
    return () => [{ id: "photos", required }];
  } catch {
    return (current) => current;
  }
}

/** Why "Save reading" is disabled, first thing to do first; null when it can be saved. */
export function readSaveIssue(v: { hasMeter: boolean; dialEntered: boolean; dialOk: boolean; rolloverUnanswered: boolean; photoRequired: boolean; photos: number }): string | null {
  if (!v.hasMeter) return "There is no meter for this service point on the phone";
  if (!v.dialEntered) return "Enter the dial reading";
  if (!v.dialOk) return "Check the dial reading";
  if (v.rolloverUnanswered) return "Say whether the dial went round";
  if (v.photoRequired && v.photos === 0) return "Add a photo of the dial to save";
  return null;
}

/** The photo a meter change is still missing (M-07): both dials need one while the rule is on. */
export function meterChangePhotoIssue(v: { photoRequired: boolean; finalPhotos: number; initialPhotos: number }): string | null {
  if (!v.photoRequired) return null;
  if (v.finalPhotos === 0 && v.initialPhotos === 0) return "Add a photo of both dials to save: the old meter's and the new meter's";
  if (v.finalPhotos === 0) return "Add a photo of the old meter's final dial to save";
  if (v.initialPhotos === 0) return "Add a photo of the new meter's first dial to save";
  return null;
}

/**
 * The job photos a finished job needs when it records a dial (M-04). The photo of a job is the evidence of the readings made
 * from it, so with the rule on a dial needs at least one. Only for the kinds whose dial becomes a reading (`JOB_DIAL_PHOTO_KINDS`):
 * a reconnection's dial found is not one. A kind whose own evidence rule already asks for photos is not asked
 * twice: the larger of the two counts. Only members who capture readings (they hold the rule) are asked; the server never
 * refuses a job for this, the form does.
 */
export function jobPhotosRequired(v: { kindKey: string | undefined; evidencePhotos: number; photoRule: boolean; seesRule: boolean; dialEntered: boolean }): { count: number; forDial: boolean } {
  const forDial = v.seesRule && v.photoRule && v.dialEntered && v.kindKey !== undefined && JOB_DIAL_PHOTO_KINDS.includes(v.kindKey);
  return { count: Math.max(v.evidencePhotos, forDial ? 1 : 0), forDial: forDial && v.evidencePhotos < 1 };
}

/** Why a photo is asked for, said where it is asked: a dial photo is the reading's evidence, not a photo of the work. */
export const dialPhotoReason = "Add a photo of the dial: this organization needs a photo as the evidence of a meter reading.";
