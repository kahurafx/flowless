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
