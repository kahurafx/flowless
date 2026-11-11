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
