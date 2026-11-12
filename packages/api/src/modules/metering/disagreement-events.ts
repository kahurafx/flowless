import { DISAGREEMENT_FINAL_STEPS, DISAGREEMENT_ORIGINS, DISAGREEMENT_PRIORITIES, DISAGREEMENT_REASONS } from "@flowless/shared-types";
import { z } from "zod";
import { defineEvent } from "../../kernel/events";
import { definePort } from "../../kernel/port-registry";
import { defineSetting } from "../../kernel/config-store";

/*
 * Reading disagreements (Phase 9 P4): the events Collections (D-02: an account with an open dispute is not disconnected) and the
 * portal (the customer's outcome message) consume, the tolerance setting, and the port through which Billing says whether the
 * period of a reading was already billed (Metering never reads Billing's tables).
 */

const caseShape = {
  disagreementId: z.uuid(),
  reference: z.string(),
  accountId: z.uuid().nullable(),
  meterId: z.uuid(),
  customerReadingId: z.uuid(),
  staffReadingId: z.uuid(),
  priority: z.enum(DISAGREEMENT_PRIORITIES),
};

export const readingDisagreementOpened = defineEvent(
  "metering.reading_disagreement_opened",
  z.object({ ...caseShape, reason: z.enum(DISAGREEMENT_REASONS), origin: z.enum(DISAGREEMENT_ORIGINS), billId: z.uuid().nullable() }),
);

export const readingDisagreementResolved = defineEvent(
  "metering.reading_disagreement_resolved",
  z.object({
    ...caseShape,
    outcome: z.enum(DISAGREEMENT_FINAL_STEPS),
    /** The plain reason the customer is told. */
    reason: z.string(),
    /** The corrected reading that now stands in the technician's place (an acceptance that needed one). */
    resultReadingId: z.uuid().nullable(),
    /** Whether the period had been billed when it was resolved (Billing then raises its correction). */
    billed: z.boolean(),
  }),
);

/** Tolerances for "do the two readings agree" (setting `metering.disagreement`). */
export const meteringDisagreementSchema = z.object({
  /** A gap up to this many units always agrees (dial rounding). */
  toleranceUnits: z.number().int().min(0).max(1000).default(2),
  /** Extra margin over the usage expected between the two readings, percent. */
  tolerancePercent: z.number().min(0).max(1000).default(10),
  /** How many earlier intervals make the account's average daily use. */
  historyIntervals: z.number().int().min(1).max(24).default(6),
});
export type MeteringDisagreement = z.infer<typeof meteringDisagreementSchema>;

export const meteringDisagreementSetting = defineSetting({
  key: "metering.disagreement",
  module: "metering",
  label: "Customer reading tolerance",
  description: "How far a customer's reading may differ from the meter reader's, allowing for the days between, before staff are asked to review it.",
  schema: meteringDisagreementSchema,
  default: { toleranceUnits: 2, tolerancePercent: 10, historyIntervals: 6 },
});

export interface ReadingBillingFacts {
  /** The account has a live bill for the period the instant falls in. */
  billed: boolean;
  invoiceNumber: string | null;
}

/** Filled by Billing (`requires: ["billing"]`); without it a reading's period is never reported billed. */
export const readingBillingPort = definePort<(tx: import("@flowless/db").Transaction, f: { accountId: string; readAt: Date }) => Promise<ReadingBillingFacts>>();
export const registerReadingBillingFacts = readingBillingPort.register;
