import { sql } from "drizzle-orm";
import { type AnyPgColumn, bigint, boolean, check, foreignKey, index, integer, jsonb, pgSchema, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import {
  CAMPAIGN_STATUSES,
  FALLBACK_REASONS,
  FALLBACK_ROUTES,
  MESSAGE_CHANNELS,
  MESSAGE_PURPOSES,
  MESSAGE_STATES,
  SMS_PROVIDERS,
  WALLET_ENTRY_KINDS,
} from "@flowless/shared-types";
import { tenantPolicy } from "../tenant";
import { organization } from "./auth";

/**
 * The Communications module's messages, receipts, templates, campaigns, wallet and fallback
 * queue (N-01 to N-07, K-07).
 *
 * - `message` is the unit of delivery, unique per organization on (subject, channel, purpose)
 *   so a re-run campaign or a replayed event never sends twice (N-01). Its identity columns
 *   (subject, recipient, template, body) never change. The app role may UPDATE only the
 *   delivery columns (`status`, `attempts`, `next_attempt_at`, `provider*`, `cost`,
 *   `currency`, `last_error`, `submitted_at`, `delivered_at`, `updated_at`), because delivery
 *   is a state that moves (queued, submitted, delivered, failed); a trigger allows only the
 *   moves in `MESSAGE_MOVES`. No DELETE.
 * - `provider_receipt` and `wallet_ledger` are append-only. The wallet balance is the sum of
 *   its ledger, computed on read and never stored; amounts are signed bigint minor units.
 * - `template`, `campaign`, `fallback_queue` and `opt_out` are working records: configuration
 *   and worklists that staff change (column-limited updates for the worklists).
 */
export const communications = pgSchema("communications");

const organizationId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organization.id);

const oneOf = (column: AnyPgColumn, values: readonly string[]) =>
  sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;

const stamp = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const template = communications.table(
  "template",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** The template name a notification names (`notify({ template })`, default its topic), e.g. "billing.invoice_issued". */
    key: text("key").notNull(),
    language: text("language").notNull(),
    channel: text("channel", { enum: MESSAGE_CHANNELS }).notNull(),
    purpose: text("purpose", { enum: MESSAGE_PURPOSES }).notNull().default("other"),
    subject: text("subject"),
    /** Text with `{{placeholder}}` fields filled from the event's data. */
    body: text("body").notNull(),
    active: boolean("active").notNull().default(true),
    /** N-07: the version in force; every save writes a `template_version` row with the same number. */
    version: integer("version").notNull().default(1),
    createdAt: stamp(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("template_organization_id_id_unique").on(t.organizationId, t.id),
    check("template_version_positive", sql`${t.version} >= 1`),
    unique("template_key_unique").on(t.organizationId, t.key, t.language, t.channel),
    check("template_key_present", sql`length(btrim(${t.key})) > 0`),
    check("template_language_valid", sql`${t.language} ~ '^[a-z]{2}(-[A-Za-z]{2,4})?$'`),
    check("template_channel_valid", oneOf(t.channel, MESSAGE_CHANNELS)),
    check("template_purpose_valid", oneOf(t.purpose, MESSAGE_PURPOSES)),
    tenantPolicy(t.organizationId),
  ],
);

/** N-07: every saved state of a template, append-only. Rendered messages keep their own body, so history never changes what was sent. */
export const templateVersion = communications.table(
  "template_version",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    templateId: uuid("template_id").notNull(),
    version: integer("version").notNull(),
    subject: text("subject"),
    body: text("body").notNull(),
    purpose: text("purpose", { enum: MESSAGE_PURPOSES }).notNull(),
    active: boolean("active").notNull(),
    note: text("note").notNull().default(""),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: stamp(),
  },
  (t) => [
    foreignKey({ name: "template_version_template_fk", columns: [t.organizationId, t.templateId], foreignColumns: [template.organizationId, template.id] }),
    unique("template_version_unique").on(t.organizationId, t.templateId, t.version),
    check("template_version_positive", sql`${t.version} >= 1`),
    tenantPolicy(t.organizationId),
  ],
);

export const campaign = communications.table(
  "campaign",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    name: text("name").notNull(),
    templateKey: text("template_key").notNull(),
    channel: text("channel", { enum: MESSAGE_CHANNELS }).notNull(),
    purpose: text("purpose", { enum: MESSAGE_PURPOSES }).notNull().default("campaign"),
    /** Who it goes to: a saved filter (area, route, status, arrears), evaluated when the campaign runs. */
    audience: jsonb("audience").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status", { enum: CAMPAIGN_STATUSES }).notNull().default("draft"),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: stamp(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("campaign_organization_id_id_unique").on(t.organizationId, t.id),
    check("campaign_status_valid", oneOf(t.status, CAMPAIGN_STATUSES)),
    check("campaign_channel_valid", oneOf(t.channel, MESSAGE_CHANNELS)),
    check("campaign_purpose_valid", oneOf(t.purpose, MESSAGE_PURPOSES)),
    check("campaign_name_present", sql`length(btrim(${t.name})) > 0`),
    index("campaign_list_idx").on(t.organizationId, t.createdAt.desc()),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * N-03: the accounts a campaign expected, fixed when it was prepared (insert-only). `subject_ref`
 * is the key of the message each would get (an invoice id, a service point and cycle), so what
 * happened to each member is read from the messages and fallback entries, not stored here.
 */
export const campaignMember = communications.table(
  "campaign_member",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    campaignId: uuid("campaign_id").notNull(),
    /** An Accounts id (opaque). */
    accountId: uuid("account_id").notNull(),
    /** What the message is about, as in `message.subject_ref`; null while it is not known (a bill not yet generated). */
    subjectRef: text("subject_ref"),
    /** A short label for lists (account number, service point). */
    label: text("label").notNull().default(""),
    createdAt: stamp(),
  },
  (t) => [
    foreignKey({ name: "campaign_member_campaign_fk", columns: [t.organizationId, t.campaignId], foreignColumns: [campaign.organizationId, campaign.id] }),
    unique("campaign_member_unique").on(t.organizationId, t.campaignId, t.accountId, t.label),
    index("campaign_member_list_idx").on(t.organizationId, t.campaignId),
    tenantPolicy(t.organizationId),
  ],
);

export const message = communications.table(
  "message",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    channel: text("channel", { enum: MESSAGE_CHANNELS }).notNull(),
    purpose: text("purpose", { enum: MESSAGE_PURPOSES }).notNull(),
    /** What the message is about: "invoice", "account", "notification" ... with its id or dedupe key (opaque, no foreign key). */
    subjectType: text("subject_type").notNull(),
    subjectRef: text("subject_ref").notNull(),
    campaignId: uuid("campaign_id"),
    /** An Accounts id when the recipient is an account holder (opaque). */
    accountId: uuid("account_id"),
    /** The staff member the message is for (a notice to a member, not a customer); a history column, no foreign key. */
    recipientUserId: uuid("recipient_user_id"),
    recipient: text("recipient").notNull(),
    templateKey: text("template_key").notNull(),
    language: text("language").notNull(),
    /** The rendered text as sent. */
    body: text("body").notNull(),
    status: text("status", { enum: MESSAGE_STATES }).notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    provider: text("provider"),
    providerReference: text("provider_reference"),
    /** What the provider charged, bigint minor units; the wallet is debited from it. */
    cost: bigint("cost", { mode: "bigint" }),
    currency: text("currency"),
    lastError: text("last_error"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: stamp(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("message_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "message_campaign_fk", columns: [t.organizationId, t.campaignId], foreignColumns: [campaign.organizationId, campaign.id] }),
    // N-01: one message per subject, channel and purpose, whatever re-runs or replays.
    unique("message_dedupe_unique").on(t.organizationId, t.subjectType, t.subjectRef, t.channel, t.purpose),
    index("message_queue_idx").on(t.organizationId, t.status, t.nextAttemptAt),
    index("message_list_idx").on(t.organizationId, t.createdAt.desc(), t.id.desc()),
    index("message_campaign_idx").on(t.organizationId, t.campaignId),
    uniqueIndex("message_provider_reference_unique")
      .on(t.organizationId, t.provider, t.providerReference)
      .where(sql`${t.providerReference} is not null`),
    check("message_status_valid", oneOf(t.status, MESSAGE_STATES)),
    check("message_channel_valid", oneOf(t.channel, MESSAGE_CHANNELS)),
    check("message_purpose_valid", oneOf(t.purpose, MESSAGE_PURPOSES)),
    check("message_attempts_nonnegative", sql`${t.attempts} >= 0`),
    check("message_cost_nonnegative", sql`${t.cost} is null or ${t.cost} >= 0`),
    check("message_cost_currency", sql`(${t.cost} is null) = (${t.currency} is null)`),
    check("message_recipient_present", sql`length(btrim(${t.recipient})) > 0`),
    tenantPolicy(t.organizationId),
  ],
);

/** What a provider told us about a message (N-02), as it arrived. Append-only. */
export const providerReceipt = communications.table(
  "provider_receipt",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    messageId: uuid("message_id").notNull(),
    provider: text("provider").notNull(),
    providerReference: text("provider_reference"),
    /** The provider's status word, normalized to accepted, delivered, failed or other. */
    outcome: text("outcome").notNull(),
    detail: text("detail"),
    /** The provider's callback exactly as received. */
    payload: jsonb("payload").$type<unknown>().notNull(),
    /** Repeat callbacks carry the same key and are stored once. */
    dedupeKey: text("dedupe_key").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: "provider_receipt_message_fk", columns: [t.organizationId, t.messageId], foreignColumns: [message.organizationId, message.id] }),
    unique("provider_receipt_dedupe_unique").on(t.organizationId, t.provider, t.dedupeKey),
    index("provider_receipt_message_idx").on(t.organizationId, t.messageId, t.receivedAt),
    check("provider_receipt_outcome_valid", sql`${t.outcome} in ('accepted', 'delivered', 'failed', 'other')`),
    tenantPolicy(t.organizationId),
  ],
);

/** N-05: the SMS wallet. The balance is `sum(amount)`, never stored. Append-only. */
export const walletLedger = communications.table(
  "wallet_ledger",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    kind: text("kind", { enum: WALLET_ENTRY_KINDS }).notNull(),
    /** Signed minor units: top-ups and refunds are positive, charges negative. */
    amount: bigint("amount", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    messageId: uuid("message_id"),
    reference: text("reference"),
    note: text("note").notNull().default(""),
    actorUserId: uuid("actor_user_id"),
    createdAt: stamp(),
  },
  (t) => [
    foreignKey({ name: "wallet_ledger_message_fk", columns: [t.organizationId, t.messageId], foreignColumns: [message.organizationId, message.id] }),
    // A message is charged once, and refunded once.
    uniqueIndex("wallet_ledger_message_kind_unique")
      .on(t.organizationId, t.messageId, t.kind)
      .where(sql`${t.messageId} is not null and ${t.kind} in ('charge', 'refund')`),
    uniqueIndex("wallet_ledger_reference_unique")
      .on(t.organizationId, t.kind, t.reference)
      .where(sql`${t.reference} is not null and ${t.kind} = 'top_up'`),
    index("wallet_ledger_list_idx").on(t.organizationId, t.createdAt.desc(), t.id.desc()),
    check("wallet_ledger_kind_valid", oneOf(t.kind, WALLET_ENTRY_KINDS)),
    check("wallet_ledger_amount_nonzero", sql`${t.amount} <> 0`),
    check("wallet_ledger_sign", sql`(${t.kind} in ('top_up', 'refund') and ${t.amount} > 0) or (${t.kind} = 'charge' and ${t.amount} < 0) or ${t.kind} = 'adjustment'`),
    check("wallet_ledger_currency_valid", sql`${t.currency} ~ '^[A-Z]{3}$'`),
    tenantPolicy(t.organizationId),
  ],
);

/** N-04: an account or notice that got no message, with the reason and where it goes instead. */
export const fallbackQueue = communications.table(
  "fallback_queue",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    subjectType: text("subject_type").notNull(),
    subjectRef: text("subject_ref").notNull(),
    purpose: text("purpose", { enum: MESSAGE_PURPOSES }).notNull(),
    accountId: uuid("account_id"),
    campaignId: uuid("campaign_id"),
    messageId: uuid("message_id"),
    reason: text("reason", { enum: FALLBACK_REASONS }).notNull(),
    route: text("route", { enum: FALLBACK_ROUTES }).notNull(),
    detail: text("detail").notNull().default(""),
    createdAt: stamp(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedByUserId: uuid("resolved_by_user_id"),
    resolution: text("resolution"),
  },
  (t) => [
    foreignKey({ name: "fallback_queue_message_fk", columns: [t.organizationId, t.messageId], foreignColumns: [message.organizationId, message.id] }),
    foreignKey({ name: "fallback_queue_campaign_fk", columns: [t.organizationId, t.campaignId], foreignColumns: [campaign.organizationId, campaign.id] }),
    // One open entry per subject and purpose, however many times a run lists it.
    uniqueIndex("fallback_queue_open_unique")
      .on(t.organizationId, t.subjectType, t.subjectRef, t.purpose)
      .where(sql`${t.resolvedAt} is null`),
    index("fallback_queue_list_idx").on(t.organizationId, t.createdAt.desc()),
    check("fallback_queue_reason_valid", oneOf(t.reason, FALLBACK_REASONS)),
    check("fallback_queue_route_valid", oneOf(t.route, FALLBACK_ROUTES)),
    check("fallback_queue_purpose_valid", oneOf(t.purpose, MESSAGE_PURPOSES)),
    check("fallback_queue_resolved_together", sql`(${t.resolvedAt} is null) = (${t.resolution} is null)`),
    tenantPolicy(t.organizationId),
  ],
);

/** A recipient who asked not to be messaged on a channel. Lifting an opt-out sets `lifted_at`; the row stays. */
export const optOut = communications.table(
  "opt_out",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    channel: text("channel", { enum: MESSAGE_CHANNELS }).notNull(),
    /** Phone in 254 format, or lower-case email. */
    address: text("address").notNull(),
    reason: text("reason").notNull().default(""),
    createdAt: stamp(),
    liftedAt: timestamp("lifted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("opt_out_active_unique")
      .on(t.organizationId, t.channel, t.address)
      .where(sql`${t.liftedAt} is null`),
    check("opt_out_address_present", sql`length(btrim(${t.address})) > 0`),
    check("opt_out_channel_valid", oneOf(t.channel, MESSAGE_CHANNELS)),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * Per-organization SMS provider credentials (N-02, NF-04), the same shape as Payments': each
 * save is a new row, the whole credential object is sealed with AES-256-GCM bound to the
 * organization and provider, and `masked` holds what staff may see. The newest version is in
 * force; disabling is a new version with `enabled = false`. Insert-only.
 */
export const smsProviderCredential = communications.table(
  "provider_credential",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    provider: text("provider", { enum: SMS_PROVIDERS }).notNull(),
    version: integer("version").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    ciphertext: text("ciphertext").notNull(),
    masked: jsonb("masked").$type<Record<string, string>>().notNull().default({}),
    reason: text("reason").notNull().default(""),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: stamp(),
  },
  (t) => [
    unique("comms_credential_version_unique").on(t.organizationId, t.provider, t.version),
    check("comms_credential_provider_valid", oneOf(t.provider, SMS_PROVIDERS)),
    check("comms_credential_version_positive", sql`${t.version} >= 1`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * Delivery-receipt callbacks exactly as received (NF-20): the route handler verifies the
 * secret in the URL, inserts the raw body here and queues a job. Insert-only; one row per
 * (organization, provider, dedupe key) so a provider that retries is stored once.
 */
export const smsCallbackInbox = communications.table(
  "callback_inbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    provider: text("provider", { enum: SMS_PROVIDERS }).notNull(),
    kind: text("kind").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    rawBody: text("raw_body").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("comms_callback_inbox_dedupe_unique").on(t.organizationId, t.provider, t.dedupeKey),
    check("comms_callback_inbox_provider_valid", oneOf(t.provider, SMS_PROVIDERS)),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * N-06: a reading-reminder fee that came due, once per message (the unique key is the idempotency).
 * Insert-only. Communications owns no receivable: the fee is published as
 * `communications.reminder_fee_due` for Billing to charge when it consumes it.
 */
export const reminderFee = communications.table(
  "reminder_fee",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    messageId: uuid("message_id").notNull(),
    accountId: uuid("account_id").notNull(),
    amount: bigint("amount", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    mode: text("mode").notNull(),
    createdAt: stamp(),
  },
  (t) => [
    foreignKey({ name: "reminder_fee_message_fk", columns: [t.organizationId, t.messageId], foreignColumns: [message.organizationId, message.id] }),
    unique("reminder_fee_message_unique").on(t.organizationId, t.messageId),
    check("reminder_fee_amount_positive", sql`${t.amount} > 0`),
    check("reminder_fee_currency_valid", sql`${t.currency} ~ '^[A-Z]{3}$'`),
    tenantPolicy(t.organizationId),
  ],
);
