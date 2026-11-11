/*
 * When readings go to the server on their own (Phase 9 P1c): no manual action is needed. The app syncs on
 * reconnect and on returning to the foreground (state/app.tsx) and, here, right after a visit is captured
 * while online. Pure so it is testable; "Sync now" stays as the manual option.
 */
export function shouldSendAfterCapture(s: { online: boolean; signedIn: boolean; syncing: boolean; unsentBefore: number; unsentNow: number }): boolean {
  return s.online && s.signedIn && !s.syncing && s.unsentNow > s.unsentBefore;
}
