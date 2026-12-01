import { z } from "zod";
import type { ActionEnv, UserActionEnv } from "../../kernel/action-env";
import { raiseException } from "../../kernel/exception-store";
import { runStatusCommand, type ServiceJobApplication } from "../accounts";
import { recordFieldDisconnection, recordFieldReconnection } from "./final-pending";

/*
 * Billing's applier for a completed field job (B-12; registered on Accounts' `registerServiceJobApplier`, requires
 * Billing). Accounts asks Collections' guard first and calls this only for a job that applies; this is then the one
 * actor that changes the status, through the same command id Accounts would have used. Whatever Billing does with the
 * bill (issue, baseline, pending), the supply status follows the field. Replay-safe: every step keys off the event id.
 */

const dial = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** A dial as the technician captured it: a bare number, or the dial with the "went round" confirmation. */
const dialCapture = z.union([dial.transform((d) => ({ dial: d, rollover: undefined as boolean | undefined })), z.object({ dial, rollover: z.boolean().optional() })]);

const captureSchema = z.object({
  finalReading: dialCapture.optional(),
  dialFound: dialCapture.optional(),
  /** The first version of the reconnection capture called the dial found `reading`. */
  reading: dialCapture.optional(),
});

/** The dial the job captured, or nothing: a bad or missing capture never blocks the completion (the queue tells the office). */
export function dialOfCapture(kind: "disconnect" | "reconnect", capture: unknown): { dial: number; rollover?: boolean } | null {
  const parsed = captureSchema.safeParse(capture ?? {});
  if (!parsed.success) return null;
  const found = kind === "disconnect" ? parsed.data.finalReading : (parsed.data.dialFound ?? parsed.data.reading);
  if (!found) return null;
  return found.rollover === undefined ? { dial: found.dial } : { dial: found.dial, rollover: found.rollover };
}

export async function applyFieldJob(env: ActionEnv, job: ServiceJobApplication): Promise<void> {
  const userId = env.actor.userId;
  if (!job.dated) {
    // An event from before the completion time was carried (a replay): record the supply status only, bill nothing now.
    await runStatusCommand(env, null, { id: job.eventId, accountId: job.accountId, kind: job.kind === "disconnect" ? "disconnect_service" : "reconnect_service", reason: job.reason, reasonCode: job.reasonCode });
    return;
  }
  if (!userId) {
    // The kernel's user-recording steps need a person; physical truth first, then tell the office.
    await runStatusCommand(env, null, { id: job.eventId, accountId: job.accountId, kind: job.kind === "disconnect" ? "disconnect_service" : "reconnect_service", reason: job.reason, reasonCode: job.reasonCode });
    await raiseException(env.tx, env.organizationId, {
      type: "FINAL_BILL_PENDING",
      source: "billing",
      title: `Job ${job.workOrderCode} has no technician: the final reading was not billed`,
      detail: "The supply status was applied, but the final bill (or the reconnection dial) needs the office.",
      subject: { kind: "account", ref: job.accountId },
      dedupeKey: `final_job_no_user:${job.workOrderId}`,
    });
    return;
  }
  const userEnv: UserActionEnv = { ...env, actor: { userId } };
  const captured = dialOfCapture(job.kind, job.capture);
  if (job.kind === "disconnect") {
    await recordFieldDisconnection(userEnv, null, {
      id: job.eventId,
      accountId: job.accountId,
      servicePointId: job.servicePointId,
      ...(captured ? { dial: captured.dial } : {}),
      ...(captured?.rollover !== undefined ? { rollover: captured.rollover } : {}),
      occurredAt: job.occurredAt,
      workOrderId: job.workOrderId,
      reason: job.reason,
      reasonCode: job.reasonCode,
    });
    return;
  }
  await recordFieldReconnection(userEnv, null, { id: job.eventId, accountId: job.accountId, ...(captured ? { dial: captured.dial } : {}), reason: job.reason, reasonCode: job.reasonCode });
}
