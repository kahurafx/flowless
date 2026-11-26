/*
 * The job a person may raise from a zero-consumption meter check (M-10, W-01). Nothing raises it automatically.
 * Pure: who is offered the button, where it goes and what the new-job form starts with. The procedures decide.
 */
import { workLevel, type ModuleKey, type Permission } from "@flowless/shared-types";

export const METER_CHECK_KIND = "inspection_general";
/** The job's `source`: Work Orders' free-text note of what a job came from, shown on the job. */
export const METER_CHECK_SOURCE = "Zero-consumption exception";

/** Work Orders licensed (GIS's basic level has no inspections) and the member may raise a job for anyone. */
export const canRaiseMeterCheck = (entitlements: readonly ModuleKey[], permissions: readonly Permission[]): boolean =>
  workLevel(entitlements) === "full" && permissions.includes("work_orders:assign");

/** The new-job link for a zero-consumption exception (dedupe key `zero:<meter>`); null for any other, such as a handover, which is also about a meter. */
export function meterCheckJobHref(exception: { id: string; dedupeKey: string | null; subjectRef: string }): string | null {
  if (exception.dedupeKey !== `zero:${exception.subjectRef}`) return null;
  return `/work-orders/new?${new URLSearchParams({ kind: METER_CHECK_KIND, meter: exception.subjectRef, exception: exception.id })}`;
}

/** Title and details of the job. Anything the viewer cannot read is left out. */
export function meterCheckText(context: { exceptionId: string; serial: string | null; accountNumber: string | null; address: string | null }) {
  const { exceptionId, serial, accountNumber, address } = context;
  return {
    title: serial ? `Meter check: ${serial} (zero consumption)` : "Meter check: zero consumption",
    description: [
      "Repeated zero consumption: check whether the meter is stuck or the connection unused.",
      serial && `Meter: ${serial}`,
      accountNumber && `Account: ${accountNumber}`,
      address && `Address: ${address}`,
      `Raised from reading exception ${exceptionId}`,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}
