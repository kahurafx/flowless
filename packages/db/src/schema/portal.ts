import { sql } from "drizzle-orm";
import { type AnyPgColumn, bigint, boolean, check, foreignKey, index, integer, pgSchema, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { COMPLAINT_EVENT_KINDS, COMPLAINT_STATUSES, OTP_STATUSES, PORTAL_IDENTITY_STATUSES, PORTAL_LINK_VIA, PORTAL_RATE_KINDS } from "@flowless/shared-types";
import { tenantPolicy } from "../tenant";
import { organization } from "./auth";

/**
 * The customer portal's identity and access tables (U-01, U-04). Customers are never Better Auth
 * users: no `auth.user`, no `auth.member`, no role and no permission. A customer is a
 * `customer_identity` (a verified phone) linked to Accounts' customers by id (no foreign key across
 * modules), with its own session (`portal_session`).
 *
 * - `customer_identity`: one per organization and phone. The app role may UPDATE only the sign-in and
 *   status columns; never deleted.
 * - `identity_customer`: which customers an identity speaks for. Unlinking sets `unlinked_at` (a row
 *   is kept: a staff unlink of a phone match must not be undone by the next sign-in).
 * - `otp_challenge`: hashed one-time codes, one pending per phone. A challenge is a state that moves
 *   (pending -> verified, locked or superseded; attempts count up), so the app role may UPDATE only
 *   `attempts`, `status` and `consumed_at`. The code is stored as a keyed hash, never in clear.
 * - `claim_code`: staff-issued, hashed, single use. Only the redeem and revoke columns may change.
 * - `portal_session`: the token is stored as a SHA-256; only `last_seen_at` and `revoked_at` change.
 * - `branding`: one row per organization, configuration (changes are audited with before and after).
 * - `rate_event`: insert-only counters for the portal's rate limits; keys are keyed hashes (no phone
 *   number or address in clear).
 */
export const portal = pgSchema("portal");

const organizationId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organization.id);

const oneOf = (column: AnyPgColumn, values: readonly string[]) => sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;
const stamp = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const customerIdentity = portal.table(
  "customer_identity",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** 254-format digits, never a placeholder. */
    phone: text("phone").notNull(),
    status: text("status", { enum: PORTAL_IDENTITY_STATUSES }).notNull().default("active"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull(),
    lastSignInAt: timestamp("last_sign_in_at", { withTimezone: true }),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    disabledByUserId: uuid("disabled_by_user_id"),
    disabledReason: text("disabled_reason"),
    createdAt: stamp(),
  },
  (t) => [
    unique("customer_identity_organization_id_id_unique").on(t.organizationId, t.id),
    unique("customer_identity_phone_unique").on(t.organizationId, t.phone),
    check("customer_identity_status_valid", oneOf(t.status, PORTAL_IDENTITY_STATUSES)),
    check("customer_identity_disabled_has_time", sql`${t.status} = 'active' or ${t.disabledAt} is not null`),
    tenantPolicy(t.organizationId),
  ],
);

export const identityCustomer = portal.table(
  "identity_customer",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    identityId: uuid("identity_id").notNull(),
    /** Accounts' customer, by id only. */
    customerId: uuid("customer_id").notNull(),
    via: text("via", { enum: PORTAL_LINK_VIA }).notNull(),
    claimCodeId: uuid("claim_code_id"),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
    unlinkedAt: timestamp("unlinked_at", { withTimezone: true }),
    unlinkedByUserId: uuid("unlinked_by_user_id"),
  },
  (t) => [
    unique("identity_customer_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "identity_customer_identity_fk", columns: [t.organizationId, t.identityId], foreignColumns: [customerIdentity.organizationId, customerIdentity.id] }),
    check("identity_customer_via_valid", oneOf(t.via, PORTAL_LINK_VIA)),
    check("identity_customer_claim_needs_code", sql`${t.via} <> 'claim_code' or ${t.claimCodeId} is not null`),
    uniqueIndex("identity_customer_active_unique")
      .on(t.organizationId, t.identityId, t.customerId)
      .where(sql`${t.unlinkedAt} is null`),
    index("identity_customer_customer_idx").on(t.organizationId, t.customerId),
    tenantPolicy(t.organizationId),
  ],
);

export const otpChallenge = portal.table(
  "otp_challenge",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    phone: text("phone").notNull(),
    /** HMAC-SHA256 of the code under the portal secret, bound to this challenge. */
    codeHash: text("code_hash").notNull(),
    status: text("status", { enum: OTP_STATUSES }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    /** False when no customer matched the phone: the challenge exists (so the answer looks the same) but nothing was sent. */
    deliverable: boolean("deliverable").notNull(),
    /** The claim code this challenge belongs to, when it is a claim redemption. */
    claimCodeId: uuid("claim_code_id"),
    /** The Communications dedupe key of the SMS (subject of the message). */
    deliveryRef: text("delivery_ref"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: stamp(),
  },
  (t) => [
    unique("otp_challenge_organization_id_id_unique").on(t.organizationId, t.id),
    check("otp_challenge_status_valid", oneOf(t.status, OTP_STATUSES)),
    check("otp_challenge_attempts_valid", sql`${t.attempts} >= 0 and ${t.maxAttempts} > 0`),
    uniqueIndex("otp_challenge_pending_unique")
      .on(t.organizationId, t.phone)
      .where(sql`${t.status} = 'pending'`),
    index("otp_challenge_phone_idx").on(t.organizationId, t.phone, t.createdAt),
    tenantPolicy(t.organizationId),
  ],
);

export const claimCode = portal.table(
  "claim_code",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** Accounts' customer, by id only. */
    customerId: uuid("customer_id").notNull(),
    codeHash: text("code_hash").notNull(),
    /** Why a code was needed: the customer has no usable phone, or the phone on file cannot be reached. */
    reason: text("reason").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdByUserId: uuid("created_by_user_id").notNull(),
    createdAt: stamp(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
    redeemedByIdentityId: uuid("redeemed_by_identity_id"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByUserId: uuid("revoked_by_user_id"),
  },
  (t) => [
    unique("claim_code_organization_id_id_unique").on(t.organizationId, t.id),
    uniqueIndex("claim_code_hash_unique").on(t.organizationId, t.codeHash),
    foreignKey({ name: "claim_code_identity_fk", columns: [t.organizationId, t.redeemedByIdentityId], foreignColumns: [customerIdentity.organizationId, customerIdentity.id] }),
    check("claim_code_redeemed_pair", sql`(${t.redeemedAt} is null) = (${t.redeemedByIdentityId} is null)`),
    index("claim_code_customer_idx").on(t.organizationId, t.customerId, t.createdAt),
    tenantPolicy(t.organizationId),
  ],
);

export const portalSession = portal.table(
  "portal_session",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    identityId: uuid("identity_id").notNull(),
    /** SHA-256 hex of the secret half of the token. */
    tokenHash: text("token_hash").notNull(),
    createdAt: stamp(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    unique("portal_session_organization_id_id_unique").on(t.organizationId, t.id),
    uniqueIndex("portal_session_token_unique").on(t.organizationId, t.tokenHash),
    foreignKey({ name: "portal_session_identity_fk", columns: [t.organizationId, t.identityId], foreignColumns: [customerIdentity.organizationId, customerIdentity.id] }),
    index("portal_session_identity_idx").on(t.organizationId, t.identityId),
    tenantPolicy(t.organizationId),
  ],
);

export const branding = portal.table(
  "branding",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    displayName: text("display_name").notNull(),
    /** An https address of the logo the utility hosts; serving files from the file service is a later step. */
    logoUrl: text("logo_url"),
    primaryColor: text("primary_color"),
    accentColor: text("accent_color"),
    supportPhone: text("support_phone"),
    supportEmail: text("support_email"),
    termsText: text("terms_text"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedByUserId: uuid("updated_by_user_id"),
  },
  (t) => [
    unique("branding_organization_unique").on(t.organizationId),
    check("branding_name_present", sql`length(btrim(${t.displayName})) > 0`),
    check("branding_colors_hex", sql`(${t.primaryColor} is null or ${t.primaryColor} ~ '^#[0-9a-fA-F]{6}$') and (${t.accentColor} is null or ${t.accentColor} ~ '^#[0-9a-fA-F]{6}$')`),
    check("branding_logo_https", sql`${t.logoUrl} is null or ${t.logoUrl} like 'https://%'`),
    tenantPolicy(t.organizationId),
  ],
);

export const rateEvent = portal.table(
  "rate_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    kind: text("kind", { enum: PORTAL_RATE_KINDS }).notNull(),
    /** Keyed hash of the phone number, address or organization the event counts against. */
    keyHash: text("key_hash").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    check("rate_event_kind_valid", oneOf(t.kind, PORTAL_RATE_KINDS)),
    index("rate_event_window_idx").on(t.organizationId, t.kind, t.keyHash, t.createdAt),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * A payment a signed-in customer started from the portal (P-01, U-04): which identity asked, for which
 * account and how much, under the idempotency key their device minted, and the payment event it became
 * (Payments' id, by id only). Insert-only. It is how a repeat of the same request returns the first push
 * instead of prompting the phone twice, how the hourly limits are counted, and how `pay.status` knows a
 * request is the caller's own.
 */
export const paymentRequest = portal.table(
  "payment_request",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    identityId: uuid("identity_id").notNull(),
    /** Accounts' account, by id only. */
    accountId: uuid("account_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    amount: bigint("amount", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    /** Payments' payment event, by id only. */
    paymentEventId: uuid("payment_event_id").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    unique("payment_request_organization_id_id_unique").on(t.organizationId, t.id),
    unique("payment_request_key_unique").on(t.organizationId, t.identityId, t.idempotencyKey),
    foreignKey({ name: "payment_request_identity_fk", columns: [t.organizationId, t.identityId], foreignColumns: [customerIdentity.organizationId, customerIdentity.id] }),
    index("payment_request_identity_idx").on(t.organizationId, t.identityId, t.createdAt),
    index("payment_request_account_idx").on(t.organizationId, t.accountId, t.createdAt),
    check("payment_request_amount_positive", sql`${t.amount} > 0`),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- readings and complaints (Phase 9 P4) ---------- */

/** Which portal identity sent a reading (insert-only): where the outcome message goes. The reading itself is Metering's. */
export const readingSubmission = portal.table(
  "reading_submission",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** Metering's reading, by id only. */
    readingId: uuid("reading_id").notNull(),
    identityId: uuid("identity_id").notNull(),
    accountId: uuid("account_id").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    unique("reading_submission_reading_unique").on(t.organizationId, t.readingId),
    foreignKey({ name: "reading_submission_identity_fk", columns: [t.organizationId, t.identityId], foreignColumns: [customerIdentity.organizationId, customerIdentity.id] }),
    index("reading_submission_identity_idx").on(t.organizationId, t.identityId, t.createdAt),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * A customer's complaint. The row is the original and never changes: the text is what they wrote. Status, assignee and
 * everything said afterwards are insert-only `complaint_event` rows (the timeline); the current status is the newest `status` event.
 */
export const complaint = portal.table(
  "complaint",
  {
    /** Minted by the device, so a retry returns the same complaint. */
    id: uuid("id").primaryKey(),
    organizationId: organizationId(),
    reference: text("reference").notNull(),
    identityId: uuid("identity_id").notNull(),
    /** Accounts' customer the complaint is for (one the identity speaks for) and the account, if they named one. */
    customerId: uuid("customer_id").notNull(),
    accountId: uuid("account_id"),
    category: text("category").notNull(),
    body: text("body").notNull(),
    fingerprint: text("fingerprint").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    unique("complaint_organization_id_id_unique").on(t.organizationId, t.id),
    unique("complaint_reference_unique").on(t.organizationId, t.reference),
    foreignKey({ name: "complaint_identity_fk", columns: [t.organizationId, t.identityId], foreignColumns: [customerIdentity.organizationId, customerIdentity.id] }),
    check("complaint_body_present", sql`length(btrim(${t.body})) > 0`),
    index("complaint_identity_idx").on(t.organizationId, t.identityId, t.createdAt),
    index("complaint_account_idx").on(t.organizationId, t.accountId),
    tenantPolicy(t.organizationId),
  ],
);

export const complaintEvent = portal.table(
  "complaint_event",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    organizationId: organizationId(),
    complaintId: uuid("complaint_id").notNull(),
    kind: text("kind", { enum: COMPLAINT_EVENT_KINDS }).notNull(),
    actorKind: text("actor_kind").notNull(),
    /** The identity id (customer) or user id (staff); null for the system. */
    actorRef: uuid("actor_ref"),
    /** For `status` events. */
    status: text("status", { enum: COMPLAINT_STATUSES }),
    /** For `assigned` events. */
    assigneeUserId: uuid("assignee_user_id"),
    body: text("body").notNull().default(""),
    /** Whether the customer sees it (an internal note does not). */
    visibleToCustomer: boolean("visible_to_customer").notNull().default(true),
    /** Photos (kernel files) attached to the event. */
    fileIds: uuid("file_ids").array().notNull().default(sql`'{}'::uuid[]`),
    /** For `linked` events: a case in another module (a dispute, a work order) that carries this complaint on. */
    linkKind: text("link_kind"),
    linkRef: text("link_ref"),
    createdAt: stamp(),
  },
  (t) => [
    foreignKey({ name: "complaint_event_complaint_fk", columns: [t.organizationId, t.complaintId], foreignColumns: [complaint.organizationId, complaint.id] }),
    check("complaint_event_kind_valid", oneOf(t.kind, COMPLAINT_EVENT_KINDS)),
    check("complaint_event_actor_valid", sql`${t.actorKind} in ('customer', 'staff', 'system')`),
    check("complaint_event_status_valid", sql`(${t.kind} = 'status') = (${t.status} is not null) and (${t.status} is null or ${t.status} in ('open', 'in_progress', 'resolved', 'closed'))`),
    check("complaint_event_assigned_has_user", sql`${t.kind} <> 'assigned' or ${t.assigneeUserId} is not null`),
    check("complaint_event_link_pair", sql`(${t.linkKind} is null) = (${t.linkRef} is null) and (${t.kind} = 'linked') = (${t.linkKind} is not null)`),
    index("complaint_event_complaint_idx").on(t.organizationId, t.complaintId, t.seq),
    tenantPolicy(t.organizationId),
  ],
);
