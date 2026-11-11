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
