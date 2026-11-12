import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";

/** U-01, NF-05, NF-32: the portal's sign-in limits, per organization. */
export const securitySettingSchema = z.object({
  otp: z
    .object({
      length: z.number().int().min(4).max(8).default(6),
      ttlMinutes: z.number().int().min(1).max(60).default(10),
      /** Wrong guesses before the code is locked; a new code is then needed. */
      maxAttempts: z.number().int().min(1).max(10).default(5),
      /** The shortest wait before another code to the same number. */
      resendAfterSeconds: z.number().int().min(0).max(600).default(30),
    })
    .default({ length: 6, ttlMinutes: 10, maxAttempts: 5, resendAfterSeconds: 30 }),
  /** Per hour. Each is counted whether or not the number is known, so a limit tells nothing about who is a customer. */
  limits: z
    .object({
      otpPerPhone: z.number().int().min(1).max(100).default(5),
      otpPerAddress: z.number().int().min(1).max(1000).default(30),
      otpPerOrganization: z.number().int().min(1).max(100000).default(500),
      /** Wrong codes (one-time or claim) from one address. */
      failuresPerAddress: z.number().int().min(1).max(1000).default(20),
      /** Wrong codes against one phone number. */
      failuresPerPhone: z.number().int().min(1).max(1000).default(15),
      /** Claims by transaction code a signed-in customer may submit an hour (every attempt counts, found or not). */
      claimsPerIdentity: z.number().int().min(1).max(1000).default(10),
      claimsPerAddress: z.number().int().min(1).max(1000).default(30),
    })
    .default({ otpPerPhone: 5, otpPerAddress: 30, otpPerOrganization: 500, failuresPerAddress: 20, failuresPerPhone: 15, claimsPerIdentity: 10, claimsPerAddress: 30 }),
  session: z.object({ ttlHours: z.number().int().min(1).max(24 * 365).default(24 * 30) }).default({ ttlHours: 24 * 30 }),
  claim: z
    .object({
      ttlHours: z.number().int().min(1).max(24 * 30).default(72),
      /** With Communications licensed, redeeming a code also needs a one-time code to the new phone. */
      requireOtp: z.boolean().default(true),
    })
    .default({ ttlHours: 72, requireOtp: true }),
});
export type SecuritySetting = z.infer<typeof securitySettingSchema>;

export const securitySetting = defineSetting<SecuritySetting>({
  key: "portal.security",
  module: "portal",
  label: "Portal sign-in",
  description: "One-time code and claim code lifetimes, attempt limits, rate limits and session length for the customer portal.",
  schema: securitySettingSchema,
  default: securitySettingSchema.parse({}),
});

/**
 * Phase 9 P4 (M-03, M-11): customer readings and the bill-level "my reading is different". `windowDays` after the bill's issue
 * date; inside it, with a dial photo, a dispute is handled first (priority high). `photoRequired` refuses a dispute without a photo.
 * Outside the window the reading is still stored and compared, at normal priority. The tolerances for "do the readings agree"
 * are Metering's (`metering.disagreement`).
 */
export const readingDisputeSchema = z.object({
  windowDays: z.number().int().min(0).max(365).default(14),
  photoRequired: z.boolean().default(true),
  /** Readings one portal identity may send in 24 hours (replays do not count). */
  perDayLimit: z.number().int().min(1).max(100).default(10),
});
export type ReadingDispute = z.infer<typeof readingDisputeSchema>;

export const readingDisputeSetting = defineSetting<ReadingDispute>({
  key: "portal.readingDispute",
  module: "portal",
  label: "Customer readings and bill disputes",
  description: "How long after a bill a customer may dispute its reading with priority, whether a dial photo is required, and how many readings one customer may send a day.",
  schema: readingDisputeSchema,
  default: readingDisputeSchema.parse({}),
});

/** Phase 9 P4 (complaints): the categories the customer picks from and when an unattended complaint becomes overdue. */
export const complaintsSchema = z.object({
  categories: z
    .array(z.object({ key: z.string().regex(/^[a-z][a-z0-9_]*$/).max(40), label: z.string().trim().min(1).max(80) }))
    .min(1)
    .max(30)
    .default([
      { key: "billing", label: "Billing" },
      { key: "meter_reading", label: "Meter reading" },
      { key: "water_supply", label: "Water supply" },
      { key: "leak", label: "Leak" },
      { key: "service", label: "Service" },
      { key: "other", label: "Other" },
    ]),
  /** A complaint nobody has taken after this many hours, or still unresolved after `resolveWithinDays` days, is flagged overdue. */
  assignWithinHours: z.number().int().min(1).max(24 * 30).default(24),
  resolveWithinDays: z.number().int().min(1).max(365).default(7),
  perDayLimit: z.number().int().min(1).max(100).default(10),
});
export type ComplaintsSetting = z.infer<typeof complaintsSchema>;

export const complaintsSetting = defineSetting<ComplaintsSetting>({
  key: "portal.complaints",
  module: "portal",
  label: "Customer complaints",
  description: "The complaint categories customers choose from and the times after which an unassigned or unresolved complaint is overdue.",
  schema: complaintsSchema,
  default: complaintsSchema.parse({}),
});
