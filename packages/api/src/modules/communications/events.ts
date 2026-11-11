import { FALLBACK_REASONS, FALLBACK_ROUTES, MESSAGE_CHANNELS, MESSAGE_PURPOSES, MESSAGE_STATES } from "@flowless/shared-types";
import { z } from "zod";
import { defineEvent } from "../../kernel/events";

/*
 * What Communications publishes on the kernel outbox (K-09), versioned (NF-32). Money is a
 * decimal string of minor units. The delivery pipeline (C2) publishes these; Communications
 * consumes `notification.requested` (kernel) and other modules' facts, and reads no other
 * module's tables.
 */

/** A message moved to a new state (N-01, N-02). */
export const messageStateChanged = defineEvent(
  "communications.message_state_changed",
  z.object({
    messageId: z.uuid(),
    channel: z.enum(MESSAGE_CHANNELS),
    purpose: z.enum(MESSAGE_PURPOSES),
    subjectType: z.string(),
    subjectRef: z.string(),
    fromState: z.enum(MESSAGE_STATES).nullable(),
    toState: z.enum(MESSAGE_STATES),
    attempts: z.number().int(),
    cost: z.string().regex(/^\d+$/).nullable(),
  }),
);

/** An account or notice got no message and went to the fallback queue (N-04). */
export const messageFallbackQueued = defineEvent(
  "communications.message_fallback_queued",
  z.object({
    fallbackId: z.uuid(),
    subjectType: z.string(),
    subjectRef: z.string(),
    purpose: z.enum(MESSAGE_PURPOSES),
    reason: z.enum(FALLBACK_REASONS),
    route: z.enum(FALLBACK_ROUTES),
  }),
);

/** N-01: staff resent a bill message at the customer request. With `chargeCustomer` the organization wants the resend billed; Communications bills nothing itself. */
export const resendRequested = defineEvent(
  "communications.resend_requested",
  z.object({ messageId: z.uuid(), originalMessageId: z.uuid(), subjectRef: z.string(), accountId: z.uuid().nullable(), chargeCustomer: z.boolean() }),
);

/**
 * N-06: a reading-reminder fee came due for an account (once per message). Communications posts
 * nothing to the receivable: Billing has no published ad-hoc charge yet, so whoever bills it
 * consumes this. Money is a decimal string of minor units.
 */
export const reminderFeeDue = defineEvent(
  "communications.reminder_fee_due",
  z.object({ messageId: z.uuid(), accountId: z.uuid(), amount: z.string().regex(/^\d+$/), currency: z.string(), mode: z.enum(["confirmed_delivery", "on_submit"]), subjectRef: z.string() }),
);

/** N-03: a campaign was prepared, started a run, or finished one. */
export const campaignChanged = defineEvent(
  "communications.campaign_changed",
  z.object({ campaignId: z.uuid(), kind: z.string(), status: z.enum(["draft", "running", "completed", "cancelled"]), expected: z.number().int() }),
);

/** N-04, N-07: an address was opted out of, or back into, a channel. */
export const optOutChanged = defineEvent(
  "communications.opt_out_changed",
  z.object({ channel: z.enum(MESSAGE_CHANNELS), address: z.string(), optedOut: z.boolean(), source: z.enum(["staff", "inbound"]) }),
);
