/*
 * The job assignment notices setting (`work-orders.notifications`; W-02, K-07, N-07): how a
 * person is told a job is theirs. Pure; the API validates the value again.
 */

export interface NoticesForm {
  inApp: boolean;
  sms: boolean;
}

/** The stored value as the form holds it, with the setting's own defaults (in-app on, SMS off). */
export function noticesToForm(value: unknown): NoticesForm {
  const v = (value ?? {}) as { inApp?: unknown; sms?: unknown };
  return { inApp: v.inApp !== false, sms: v.sms === true };
}

/** One line for the version history. */
export function summarizeNotices({ inApp, sms }: NoticesForm): string {
  if (inApp && sms) return "In-app notice and SMS";
  if (inApp) return "In-app notice only";
  return sms ? "SMS only" : "Nobody is told";
}

/** What the choices on screen will mean, said before they are saved. */
export function noticesOutcome({ inApp, sms }: NoticesForm): string {
  if (inApp && sms) return "The person given a job gets a notice in the app and an SMS.";
  if (inApp) return "The person given a job gets a notice in the app. No SMS is sent.";
  if (sms) return "The person given a job gets an SMS only. Nothing appears under the bell.";
  return "Both are off: nobody is told when a job is assigned to them. They find it in their job list.";
}
