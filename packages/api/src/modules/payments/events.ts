import { PAYMENT_CHANNELS, PAYMENT_STATES } from "@flowless/shared-types";
import { z } from "zod";
import { defineEvent } from "../../kernel/events";

/*
 * What Payments publishes on the kernel outbox (K-09), versioned (NF-32). Payloads are JSON:
 * money is a decimal string of minor units, instants are ISO strings. Webhooks (K-11),
 * Collections and Communications consume these; none reads Payments' tables.
 */

const minor = z.string().regex(/^\d+$/, "minor units as digits");

const facts = {
  paymentEventId: z.uuid(),
  channel: z.enum(PAYMENT_CHANNELS),
  providerReference: z.string(),
  amount: minor,
  currency: z.string(),
};

/** A raw payment event was recorded (P-02), in whatever state it started in, including a duplicate. */
export const paymentRecorded = defineEvent(
  "payments.payment_recorded",
  z.object({ ...facts, state: z.enum(PAYMENT_STATES), occurredAt: z.iso.datetime(), duplicateOfEventId: z.uuid().nullable() }),
);

/** A payment moved to a new state (P-05). `accountId` and `transactionId` are set once matched and posted. */
export const paymentStateChanged = defineEvent(
  "payments.payment_state_changed",
  z.object({
    ...facts,
    fromState: z.enum(PAYMENT_STATES).nullable(),
    toState: z.enum(PAYMENT_STATES),
    accountId: z.uuid().nullable(),
    transactionId: z.uuid().nullable(),
    reason: z.string(),
  }),
);

/** A receipt was issued for a posted payment (P-10); Communications and webhooks consume it. */
export const receiptIssued = defineEvent(
  "payments.receipt_issued",
  z.object({
    paymentEventId: z.uuid(),
    receiptId: z.uuid(),
    number: z.string(),
    accountId: z.uuid(),
    channel: z.enum(PAYMENT_CHANNELS),
    providerReference: z.string(),
    amount: minor,
    currency: z.string(),
  }),
);
