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

/** N-04, N-07: an address was opted out of, or back into, a channel. */
export const optOutChanged = defineEvent(
  "communications.opt_out_changed",
  z.object({ channel: z.enum(MESSAGE_CHANNELS), address: z.string(), optedOut: z.boolean(), source: z.enum(["staff", "inbound"]) }),
);
