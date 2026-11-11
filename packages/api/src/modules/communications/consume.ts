import { z } from "zod";
import { defineConsumer } from "../../kernel/events";
import { notificationRequested } from "../../kernel/notification-store";
import { requestMessage } from "./request";

export { purposeOf, renderTemplate } from "./render";

/*
 * Turns a `notification.requested` event into a message (N-01, N-04, K-07). Idempotent: the
 * message is unique per subject, channel and purpose, so a replay or a second delivery of the
 * event finds the row and stops. The rules (fallback reasons, opt-out, template) are in
 * `request.ts`, shared with the module's own triggers. Replays do nothing (effects outside the
 * database must not repeat).
 */
export const notificationRequestedConsumer = defineConsumer({
  name: "communications.deliver_notification",
  module: "communications",
  event: notificationRequested,
  async handle(ctx, payload) {
    if (ctx.replay) return;
    await requestMessage(ctx.tx, ctx.organizationId, {
      subjectType: "notification",
      subjectRef: payload.dedupeKey ?? ctx.eventId,
      channel: payload.channel,
      to: payload.to,
      template: payload.template,
      topic: payload.topic,
      data: payload.data,
      accountId: z.uuid().safeParse(payload.data.accountId).success ? (payload.data.accountId as string) : null,
    });
  },
});
