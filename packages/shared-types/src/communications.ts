/*
 * Communications vocabulary shared by the API, the database checks and the screens (N-01 to
 * N-07). A message's state moves forward only, and the database refuses any other move
 * (`communications.is_valid_message_move`); a test keeps the two in step.
 */

/** The channels Communications delivers on (K-07). In-app stays in the kernel. */
export const MESSAGE_CHANNELS = ["sms", "email", "push", "whatsapp"] as const;
export type MessageChannel = (typeof MESSAGE_CHANNELS)[number];

/** N-01: where a message is in its delivery. `delivered` is final; `failed` may be queued again for a retry (N-03). */
export const MESSAGE_STATES = ["queued", "submitted", "delivered", "failed"] as const;
export type MessageState = (typeof MESSAGE_STATES)[number];

export const MESSAGE_MOVES: Readonly<Record<MessageState, readonly MessageState[]>> = {
  queued: ["submitted", "failed"],
  submitted: ["delivered", "failed", "queued"],
  delivered: [],
  failed: ["queued"],
};

export const canMoveMessage = (from: MessageState, to: MessageState): boolean => MESSAGE_MOVES[from].includes(to);

/** N-05: what a wallet entry is. Amounts are signed minor units: credits positive, debits negative. */
export const WALLET_ENTRY_KINDS = ["top_up", "charge", "refund", "adjustment"] as const;
export type WalletEntryKind = (typeof WALLET_ENTRY_KINDS)[number];

export const CAMPAIGN_STATUSES = ["draft", "running", "completed", "cancelled"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/** N-03: what a campaign is a run of. `bill_ready` sends the bill message for a billing cycle's invoices; `reading_reminder` the reminder for a route's cycle. */
export const CAMPAIGN_KINDS = ["bill_ready", "reading_reminder"] as const;
export type CampaignKind = (typeof CAMPAIGN_KINDS)[number];

/**
 * N-03: why an expected account has no message that is on its way, computed from state on every
 * read (never stored): the message does not exist yet, or a rule kept it from being made, or it
 * exists but is failed or held.
 */
export const UNREACHED_REASONS = [
  "not_yet_generated",
  "not_run",
  "trigger_disabled",
  "opted_out",
  "no_phone",
  "placeholder_phone",
  "no_template",
  "provider_unavailable",
  "wallet_hold",
  "failed",
  "already_read",
  "not_requested",
] as const;
export type UnreachedReason = (typeof UNREACHED_REASONS)[number];

/** N-06: when the reading-reminder fee is charged. */
export const REMINDER_FEE_MODES = ["confirmed_delivery", "on_submit"] as const;
export type ReminderFeeMode = (typeof REMINDER_FEE_MODES)[number];

/** N-04: why an account got no message. */
export const FALLBACK_REASONS = ["no_phone", "placeholder_phone", "no_email", "opted_out", "wallet_empty", "delivery_failed", "no_template", "provider_unavailable"] as const;
export type FallbackReason = (typeof FALLBACK_REASONS)[number];

/** N-04: where the notice goes instead. */
export const FALLBACK_ROUTES = ["portal", "email", "print", "technician"] as const;
export type FallbackRoute = (typeof FALLBACK_ROUTES)[number];

/** What a message is for: deduplication is per subject, channel and purpose. */
export const MESSAGE_PURPOSES = ["invoice", "receipt", "reminder", "disconnection_notice", "reading_request", "campaign", "alert", "other"] as const;
export type MessagePurpose = (typeof MESSAGE_PURPOSES)[number];

/**
 * N-01: invoice types whose bill-ready SMS is off unless the organization says otherwise. Material charges
 * (N3) are an account-level job cost, not a monthly bill, so they do not message the customer by default.
 */
export const BILL_READY_DEFAULT_OFF_INVOICE_TYPES: readonly string[] = ["materials"];

/**
 * N-01: does an invoice of this type get a bill-ready message, given the organization's per-code choices
 * (`communications.triggers` `billReady.invoiceTypes`)? A configured code wins; otherwise the default above;
 * an unknown code (null: the type could not be resolved) follows the master switch, which the caller checks first.
 */
export function billReadySendsFor(overrides: Readonly<Record<string, boolean>> | undefined, code: string | null): boolean {
  if (code === null) return true;
  const chosen = overrides?.[code];
  if (chosen !== undefined) return chosen;
  return !BILL_READY_DEFAULT_OFF_INVOICE_TYPES.includes(code);
}

/** Languages templates are written in. */
export const TEMPLATE_LANGUAGES = ["en", "sw"] as const;
export type TemplateLanguage = (typeof TEMPLATE_LANGUAGES)[number];

/** N-02: the SMS providers an organization can configure. `fake` records messages and never leaves the process (development and tests). */
export const SMS_PROVIDERS = ["africastalking", "fake"] as const;
export type SmsProvider = (typeof SMS_PROVIDERS)[number];

/** N-02: what a provider receipt says, normalized from the provider's own words. */
export const RECEIPT_OUTCOMES = ["accepted", "delivered", "failed", "other"] as const;
export type ReceiptOutcome = (typeof RECEIPT_OUTCOMES)[number];
