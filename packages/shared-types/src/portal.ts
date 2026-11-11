/** Customer portal vocabulary (U-01, U-04). The portal module's schema checks are built from these. */
export const PORTAL_IDENTITY_STATUSES = ["active", "disabled"] as const;
export type PortalIdentityStatus = (typeof PORTAL_IDENTITY_STATUSES)[number];

/** How an identity came to be linked to a customer: the phone matched a contact, or a claim code was redeemed. */
export const PORTAL_LINK_VIA = ["phone_match", "claim_code"] as const;
export type PortalLinkVia = (typeof PORTAL_LINK_VIA)[number];

export const OTP_STATUSES = ["pending", "verified", "locked", "superseded"] as const;
export type OtpStatus = (typeof OTP_STATUSES)[number];

/** What the portal's rate limiter counts (insert-only `portal.rate_event`). */
export const PORTAL_RATE_KINDS = ["otp_request", "otp_fail", "claim_fail", "claim_request"] as const;
export type PortalRateKind = (typeof PORTAL_RATE_KINDS)[number];

/*
 * Phase 9 P4. Customer readings and complaints.
 */

/** Why a customer's reading and the meter reader's disagree. */
export const DISAGREEMENT_REASONS = ["lower", "excess", "customer_dispute"] as const;
export type DisagreementReason = (typeof DISAGREEMENT_REASONS)[number];

export const DISAGREEMENT_PRIORITIES = ["high", "normal"] as const;
export type DisagreementPriority = (typeof DISAGREEMENT_PRIORITIES)[number];

/** How a disagreement case begins: detected from a self-reading, or raised by the customer against a bill. */
export const DISAGREEMENT_ORIGINS = ["detected", "bill_dispute"] as const;
export type DisagreementOrigin = (typeof DISAGREEMENT_ORIGINS)[number];

/** What staff do to a case. `confirmed_staff` and `accepted_customer` end it; a re-read request keeps it open. */
export const DISAGREEMENT_STEP_KINDS = ["reread_requested", "confirmed_staff", "accepted_customer"] as const;
export type DisagreementStepKind = (typeof DISAGREEMENT_STEP_KINDS)[number];
export const DISAGREEMENT_FINAL_STEPS = ["confirmed_staff", "accepted_customer"] as const;

/** What a customer sees about a reading they sent. Never "discarded". */
export const CUSTOMER_READING_STATUSES = ["received", "under_review", "accepted", "reviewed"] as const;
export type CustomerReadingStatus = (typeof CUSTOMER_READING_STATUSES)[number];

export const COMPLAINT_STATUSES = ["open", "in_progress", "resolved", "closed"] as const;
export type ComplaintStatus = (typeof COMPLAINT_STATUSES)[number];

/** The complaint categories an organization starts with; the list is configuration (`portal.complaints`). */
export const DEFAULT_COMPLAINT_CATEGORIES = ["billing", "meter_reading", "water_supply", "leak", "service", "other"] as const;

export const COMPLAINT_EVENT_KINDS = ["created", "note", "assigned", "status", "response", "linked"] as const;
export type ComplaintEventKind = (typeof COMPLAINT_EVENT_KINDS)[number];
