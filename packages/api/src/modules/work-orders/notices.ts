import type { Transaction } from "@flowless/db";
import { z } from "zod";
import { defineSetting, readSetting } from "../../kernel/config-store";
import { openDedupeKeys, raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { STAFF_SMS_PREFIX, staffSmsOwner } from "../../kernel/member-phone";
import { notify } from "../../kernel/notification-store";

/*
 * Telling a member a job is theirs (W-02, K-07, N-07): the one path create, assign, bulk and
 * `raiseWorkOrder` use. The organization chooses the channels. In-app goes to the inbox; SMS is
 * handed to Communications, which finds the member's number and reports what it cannot send.
 * Nothing here may stop the job: it runs in a savepoint, and a failure becomes an exception.
 */

/** The template and notification topic of the assignment notice. */
export const ASSIGNED_TOPIC = "work_orders.assigned";
/** One per organization: SMS is switched on and Communications cannot take it. */
export const unlicensedSmsKey = "work_orders.notify:sms_unlicensed";
const failedKey = (userId: string) => `work_orders.notify:failed:${userId}`;

/** SMS is no longer wanted, so what could not be sent no longer needs anyone. */
async function closeSmsExceptions(tx: Transaction) {
  const note = "Assignment SMS is switched off";
  await resolveByDedupeKey(tx, unlicensedSmsKey, note);
  for (const key of await openDedupeKeys(tx, STAFF_SMS_PREFIX)) await resolveByDedupeKey(tx, key, note);
}

export const notificationSetting = defineSetting({
  key: "work-orders.notifications",
  module: "work-orders",
  label: "Job assignment notices",
  description:
    "How a person is told that a job has been given to them: in the app's inbox, by SMS to their own phone number (needs Communications), both or neither.",
  schema: z.object({ inApp: z.boolean().default(true), sms: z.boolean().default(false) }),
  default: { inApp: true, sms: false },
  async onSaved(tx, _organizationId, value) {
    if (!value.sms) await closeSmsExceptions(tx);
  },
});

export interface AssignmentNotice {
  order: { id: string; code: string; title: string };
  assigneeId: string | null;
  /** The person doing this, who is not told what they just did; null when the system raised the job. */
  actingUserId: string | null;
  /** The create or assign event: one notice per assignment, and a new one when a job comes back. */
  eventId: string;
}

export async function noticeAssignment(tx: Transaction, organizationId: string, input: AssignmentNotice): Promise<void> {
  const { order, assigneeId } = input;
  if (!assigneeId || assigneeId === input.actingUserId) return;
  try {
    await tx.transaction(async (sp) => {
      const setting = await readSetting(sp, notificationSetting);
      const { inApp, sms } = setting.value;
      const result = await notify(sp, organizationId, {
        to: { userId: assigneeId },
        channels: [...(inApp ? (["in_app"] as const) : []), ...(sms ? (["sms"] as const) : [])],
        topic: ASSIGNED_TOPIC,
        title: `${order.code} is assigned to you`,
        body: order.title,
        link: `/work-orders/${order.id}`,
        data: { code: order.code, title: order.title },
        dedupeKey: `work_order_assigned:${input.eventId}`,
      });
      if (!sms) await closeSmsExceptions(sp);
      else if (result.skipped.includes("sms")) {
        await raiseException(sp, organizationId, {
          type: "UNDELIVERED_MESSAGE",
          source: "work-orders",
          title: "Assignment SMS cannot be sent: Communications is not licensed",
          detail: "Job assignment notices by SMS are switched on, but Communications is not licensed for this organization. License it, or switch assignment SMS off.",
          subject: { kind: "setting", ref: notificationSetting.key },
          ownerUserId: setting.createdByUserId ?? (await staffSmsOwner(sp)),
          dedupeKey: unlicensedSmsKey,
        });
      } else await resolveByDedupeKey(sp, unlicensedSmsKey, "Communications takes assignment SMS again");
      await resolveByDedupeKey(sp, failedKey(assigneeId), "A later assignment notice went through");
    });
  } catch (error) {
    try {
      await tx.transaction(async (sp) =>
        raiseException(sp, organizationId, {
          type: "UNDELIVERED_MESSAGE",
          source: "work-orders",
          title: "A job assignment notice could not be sent",
          detail: `The notice for ${order.code} failed and the person has not been told: ${error instanceof Error ? error.message.slice(0, 400) : "unknown error"}`,
          subject: { kind: "member", ref: assigneeId },
          ownerUserId: await staffSmsOwner(sp),
          dedupeKey: failedKey(assigneeId),
        }),
      );
    } catch (second) {
      // The database itself is refusing: the job must still be raised.
      console.error("work-orders: could not record a failed assignment notice", second);
    }
  }
}
