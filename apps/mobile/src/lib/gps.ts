import type { LatLng } from "./types";

/*
 * One GPS fix per visit (NF-41, battery-aware): no tracking while reading. A fix the phone already has
 * and trusts is reused; otherwise one balanced-accuracy fix is asked for. The fix says how accurate it
 * is and how old, so the screen can say "weak signal" and the reader can retry. Pure: the Expo calls are
 * passed in.
 */
export type RawFix = { lat: number; lng: number; accuracyM: number | null; takenAt: number };
export type VisitFix = { point: LatLng; accuracyM: number | null; ageS: number; reused: boolean };

export const REUSE_MAX_AGE_MS = 60_000;
export const REUSE_MAX_ACCURACY_M = 50;
export const WEAK_ACCURACY_M = 30;

export async function fixForVisit(deps: { lastKnown: () => Promise<RawFix | null>; current: () => Promise<RawFix | null>; now: () => number }): Promise<VisitFix | null> {
  const last = await deps.lastKnown().catch(() => null);
  const now = deps.now();
  if (last && now - last.takenAt <= REUSE_MAX_AGE_MS && last.accuracyM !== null && last.accuracyM <= REUSE_MAX_ACCURACY_M) {
    return { point: { lat: last.lat, lng: last.lng }, accuracyM: last.accuracyM, ageS: Math.max(0, Math.round((now - last.takenAt) / 1000)), reused: true };
  }
  const fresh = await deps.current().catch(() => null);
  if (!fresh) return null;
  return { point: { lat: fresh.lat, lng: fresh.lng }, accuracyM: fresh.accuracyM, ageS: Math.max(0, Math.round((deps.now() - fresh.takenAt) / 1000)), reused: false };
}

export const isWeak = (fix: Pick<VisitFix, "accuracyM">) => fix.accuracyM === null || fix.accuracyM > WEAK_ACCURACY_M;
