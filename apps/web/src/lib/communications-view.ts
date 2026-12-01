import {
  CAMPAIGN_STATUSES,
  FALLBACK_REASONS,
  FALLBACK_ROUTES,
  MESSAGE_CHANNELS,
  MESSAGE_PURPOSES,
  MESSAGE_STATES,
  UNREACHED_REASONS,
  todayIn,
  type CampaignStatus,
  type FallbackReason,
  type FallbackRoute,
  type MessageChannel,
  type MessagePurpose,
  type MessageState,
  type SmsProvider,
  type UnreachedReason,
} from "@flowless/shared-types";
import type { Tone } from "./payments-view";

/*
 * The pure part of the Communications screens (N-01 to N-07): labels, tones, the SMS provider
 * credential forms and small formatters. No I/O; the API stays the authority and validates again.
 */

export const MESSAGE_STATE_LABELS: Record<MessageState, string> = { queued: "Queued", submitted: "Sent to provider", delivered: "Delivered", failed: "Failed" };
export const MESSAGE_STATE_TONES: Record<MessageState, Tone> = { queued: "info", submitted: "warning", delivered: "success", failed: "destructive" };

export const CHANNEL_LABELS: Record<MessageChannel, string> = { sms: "SMS", email: "Email", push: "Push", whatsapp: "WhatsApp" };

export const PURPOSE_LABELS: Record<MessagePurpose, string> = {
  invoice: "Bill",
  receipt: "Receipt",
  reminder: "Reminder",
  disconnection_notice: "Disconnection notice",
  reading_request: "Reading request",
  campaign: "Campaign",
  alert: "Alert",
  other: "Other",
};

export const FALLBACK_REASON_LABELS: Record<FallbackReason, string> = {
  no_phone: "No phone number",
  placeholder_phone: "Placeholder phone number",
  no_email: "No email address",
  opted_out: "Opted out",
  wallet_empty: "SMS wallet empty",
  delivery_failed: "Delivery failed",
  no_template: "No template",
  provider_unavailable: "No provider for the channel",
};

export const FALLBACK_ROUTE_LABELS: Record<FallbackRoute, string> = { portal: "Customer portal", email: "Email", print: "Print list", technician: "Technician delivery" };

export const UNREACHED_REASON_LABELS: Record<UnreachedReason, string> = {
  not_yet_generated: "Bill not generated yet",
  not_run: "Campaign not run yet",
  trigger_disabled: "Trigger switched off",
  opted_out: "Opted out",
  no_phone: "No phone number",
  placeholder_phone: "Placeholder phone number",
  no_template: "No template",
  provider_unavailable: "No SMS provider",
  wallet_hold: "Held: wallet cannot cover it",
  failed: "Delivery failed",
  already_read: "Already read",
  not_requested: "Not reached by the run yet",
};

export const CAMPAIGN_STATUS_LABELS: Record<CampaignStatus, string> = { draft: "Prepared", running: "Running", completed: "Completed", cancelled: "Cancelled" };
export const CAMPAIGN_STATUS_TONES: Record<CampaignStatus, Tone> = { draft: "secondary", running: "info", completed: "success", cancelled: "outline" };
export const CAMPAIGN_KIND_LABELS = { bill_ready: "Bill ready, by billing cycle", reading_reminder: "Reading reminder, by route" } as const;

export const WALLET_KIND_LABELS: Record<string, string> = { top_up: "Top-up", charge: "Message charge", refund: "Refund", adjustment: "Adjustment" };

export const RECEIPT_OUTCOME_TONES: Record<string, Tone> = { accepted: "info", delivered: "success", failed: "destructive", other: "secondary" };

const options = <T extends string>(values: readonly T[], labels: Record<T, string>) => values.map((v) => ({ value: v, label: labels[v] }));
export const stateOptions = options(MESSAGE_STATES, MESSAGE_STATE_LABELS);
export const channelOptions = options(MESSAGE_CHANNELS, CHANNEL_LABELS);
export const purposeOptions = options(MESSAGE_PURPOSES, PURPOSE_LABELS);
export const routeOptions = options(FALLBACK_ROUTES, FALLBACK_ROUTE_LABELS);
export const campaignStatusOptions = options(CAMPAIGN_STATUSES, CAMPAIGN_STATUS_LABELS);

export const stateOf = (v: string | undefined): MessageState | undefined => MESSAGE_STATES.find((s) => s === v);
export const channelOf = (v: string | undefined): MessageChannel | undefined => MESSAGE_CHANNELS.find((s) => s === v);
export const purposeOf = (v: string | undefined): MessagePurpose | undefined => MESSAGE_PURPOSES.find((s) => s === v);
export const routeOf = (v: string | undefined): FallbackRoute | undefined => FALLBACK_ROUTES.find((s) => s === v);
export const unreachedLabel = (reason: string) => UNREACHED_REASON_LABELS[UNREACHED_REASONS.find((r) => r === reason) ?? "not_requested"];
export const fallbackReasonLabel = (reason: string) => FALLBACK_REASON_LABELS[FALLBACK_REASONS.find((r) => r === reason) ?? "delivery_failed"];

/** Only a failed message is retried (same message, no duplicate); a bill message can be resent when the customer asks. */
export const canRetry = (state: MessageState) => state === "failed";
export const canResend = (message: { purpose: string; subjectType: string }) => message.purpose === "invoice" && message.subjectType === "invoice";

/* ---------- SMS provider credentials (N-02) ---------- */

export interface SmsCredentialField {
  name: string;
  label: string;
  kind: "text" | "secret" | "int" | "bool";
  optional?: boolean;
  hint?: string;
}

const CURRENCY: SmsCredentialField = { name: "currency", label: "Currency", kind: "text", hint: "Three letters, like KES." };

export const SMS_CREDENTIAL_FIELDS: Record<SmsProvider, { label: string; fields: readonly SmsCredentialField[] }> = {
  africastalking: {
    label: "Africa's Talking",
    fields: [
      { name: "username", label: "Username", kind: "text", hint: "Use sandbox as the username when testing." },
      { name: "apiKey", label: "API key", kind: "secret", hint: "At least 8 characters." },
      { name: "senderId", label: "Sender ID", kind: "text", optional: true, hint: "Up to 11 characters, if the account has one registered." },
      { name: "sandbox", label: "Use the sandbox", kind: "bool" },
      { name: "estimatedCost", label: "Expected cost of one SMS (minor units)", kind: "int", optional: true, hint: "The wallet must cover this before a message is sent. Default 100." },
      CURRENCY,
    ],
  },
  fake: {
    label: "Fake SMS (development)",
    fields: [{ name: "unitCost", label: "Cost of one SMS (minor units)", kind: "int", optional: true, hint: "Default 80." }, CURRENCY],
  },
};

/** The credentials object to send from the typed fields: empty optional fields are left out, whole numbers become numbers. */
export function smsCredentialsFromForm(provider: SmsProvider, form: Record<string, string>): { ok: true; value: Record<string, unknown> } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const value: Record<string, unknown> = {};
  for (const f of SMS_CREDENTIAL_FIELDS[provider].fields) {
    const text = (form[f.name] ?? "").trim();
    if (f.kind === "bool") {
      value[f.name] = text === "true";
      continue;
    }
    if (text === "") {
      if (!f.optional && f.name !== "currency") problems.push(`${f.label} is required`);
      continue;
    }
    if (f.kind === "int") {
      if (!/^\d{1,9}$/.test(text)) problems.push(`${f.label}: a whole number`);
      else value[f.name] = Number(text);
    } else value[f.name] = f.name === "currency" ? text.toUpperCase() : text;
  }
  return problems.length ? { ok: false, problems } : { ok: true, value };
}

/** What a provider is told to call, from the public base and the token (shown once). */
export function smsCallbackUrls(provider: SmsProvider, base: string, token: string): { label: string; url: string }[] {
  const root = base.replace(/\/$/, "");
  return [
    { label: "Delivery reports", url: `${root}/api/communications/${provider}/${token}/delivery` },
    { label: "Inbound messages (STOP and START replies)", url: `${root}/api/communications/${provider}/${token}/inbound` },
  ];
}

/* ---------- templates (N-07) ---------- */

/** The `{{names}}` a body uses, in order, once each. */
export function placeholdersIn(body: string): string[] {
  return [...new Set([...body.matchAll(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g)].map((m) => m[1]!))];
}

/** The character and message count the API computed for a preview. */
export const segmentsText = (p: { characters: number; segments: number; encoding: "gsm7" | "ucs2" }) =>
  `${p.characters} character${p.characters === 1 ? "" : "s"}, ${p.segments} message${p.segments === 1 ? "" : "s"}${p.encoding === "ucs2" ? " (special characters make each message shorter)" : ""}`;

/** A file name for the print list download, dated with the organization's day (not the UTC or browser one). */
export const printListFileName = (route: string, timeZone: string, now: Date = new Date()) => `fallback-${route}-${todayIn(timeZone, now)}.csv`;

/** Whole days between a moment and now, for queue ages. */
export const ageInDays = (from: Date | string, now: Date) => Math.max(0, Math.floor((now.getTime() - new Date(from).getTime()) / 86_400_000));
