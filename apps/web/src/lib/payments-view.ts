import { PAYMENT_CHANNELS, PAYMENT_STATES, RECONCILIATION_ACCEPTABLE_KINDS, startOfDayIn, type PaymentChannel, type PaymentState, type ReconciliationKind } from "@flowless/shared-types";
import { endOfDayIn, isDay } from "./dates";

/*
 * The pure part of the Payments screens (P-01 to P-11, K-11): labels, tones, small formatters
 * and the form-to-input mappers. No I/O; the API stays the authority and validates again.
 */

export const PAYMENT_STATE_LABELS: Record<PaymentState, string> = {
  initiated: "Initiated",
  pending: "Pending",
  received: "Received",
  matched: "Matched",
  unmatched: "In suspense",
  allocated: "Posted",
  reconciled: "Reconciled",
  failed: "Failed",
  reversed: "Reversed",
  duplicate: "Duplicate",
};

export type Tone = "success" | "warning" | "info" | "destructive" | "secondary" | "outline";

export const PAYMENT_STATE_TONES: Record<PaymentState, Tone> = {
  initiated: "secondary",
  pending: "info",
  received: "info",
  matched: "warning",
  unmatched: "destructive",
  allocated: "success",
  reconciled: "success",
  failed: "destructive",
  reversed: "outline",
  duplicate: "outline",
};

export const PAYMENT_CHANNEL_LABELS: Record<PaymentChannel, string> = {
  mpesa_c2b: "M-Pesa paybill",
  mpesa_stk: "M-Pesa STK push",
  bank: "Bank",
  card: "Card",
  cash: "Cash",
  cheque: "Cheque",
  bulk: "Bulk",
};

/** The reasons the receipt-cancellation approval offers (mirrors the kind's reason codes; the API refuses any other). */
export const RECEIPT_CANCELLATION_REASONS = [
  { value: "WRONG_ACCOUNT", label: "Posted to the wrong account" },
  { value: "WRONG_AMOUNT", label: "Wrong amount" },
  { value: "BOUNCED", label: "Cheque bounced or payment failed" },
  { value: "DUPLICATE", label: "Recorded twice" },
  { value: "OTHER", label: "Other (explain in the note)" },
] as const;

export const stateOptions = PAYMENT_STATES.map((s) => ({ value: s, label: PAYMENT_STATE_LABELS[s] }));
export const channelOptions = PAYMENT_CHANNELS.map((c) => ({ value: c, label: PAYMENT_CHANNEL_LABELS[c] }));

export const stateOf = (value: string | undefined): PaymentState | undefined => PAYMENT_STATES.find((s) => s === value);
export const channelOf = (value: string | undefined): PaymentChannel | undefined => PAYMENT_CHANNELS.find((c) => c === value);

/** Where a payment can still be acted on: the buttons are wayfinding, the procedures decide. */
export function paymentActions(state: PaymentState): { retryPosting: boolean; reverse: boolean; assign: boolean; cancelReceipt: boolean } {
  return {
    retryPosting: state === "matched" || state === "allocated",
    reverse: state === "matched" || state === "unmatched" || state === "allocated" || state === "reconciled",
    assign: state === "unmatched",
    cancelReceipt: state === "allocated" || state === "reconciled",
  };
}

/** "5 h", "2 d 3 h": an age from whole hours, for queues where age matters (NF-24). */
export function ageText(hours: number): string {
  if (hours < 1) return "under 1 h";
  if (hours < 48) return `${hours} h`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0 ? `${days} d` : `${days} d ${rest} h`;
}

/** Suspense age tone: the older it is, the louder (an owner is wanted after a day). */
export const ageTone = (hours: number): Tone => (hours >= 72 ? "destructive" : hours >= 24 ? "warning" : "secondary");

export const RECONCILIATION_KIND_LABELS: Record<ReconciliationKind, string> = {
  matched: "Matched",
  unverified: "Not verified (no provider report)",
  missed_callback: "Missed callback",
  missing_at_provider: "Missing at provider",
  amount_mismatch: "Amount mismatch",
  duplicate: "Duplicate",
  fees: "Provider fees",
  ledger_missing: "Not in the ledger",
  ledger_orphan: "In the ledger without a payment",
  ledger_mismatch: "Ledger disagrees",
};

export const RECONCILIATION_KIND_TONES: Record<ReconciliationKind, Tone> = {
  matched: "success",
  unverified: "secondary",
  missed_callback: "destructive",
  missing_at_provider: "destructive",
  amount_mismatch: "destructive",
  duplicate: "warning",
  fees: "warning",
  ledger_missing: "destructive",
  ledger_orphan: "destructive",
  ledger_mismatch: "destructive",
};

/** Ledger discrepancies are repaired, never accepted; matched and unverified are not problems. */
export const isAcceptableKind = (kind: ReconciliationKind): boolean => (RECONCILIATION_ACCEPTABLE_KINDS as readonly string[]).includes(kind);

export const PREVIEW_ACTION_LABELS = {
  would_post: "Will post",
  would_be_unmatched: "Will go to suspense",
  duplicate: "Already recorded",
  rejected: "Rejected",
  skipped: "Skipped",
} as const;

export const PREVIEW_ACTION_TONES: Record<keyof typeof PREVIEW_ACTION_LABELS, Tone> = {
  would_post: "success",
  would_be_unmatched: "warning",
  duplicate: "outline",
  rejected: "destructive",
  skipped: "secondary",
};

export const CLAIM_STATUS_LABELS: Record<string, string> = { open: "Open", confirmed: "Confirmed", rejected: "Rejected", superseded: "Superseded" };

/** The mapping hint shown beside the statement upload: what the configured format expects of the CSV. */
export function statementHint(format: { delimiter?: string; hasHeader?: boolean; dateFormat?: string; columns?: Record<string, string | number | undefined> } | null): string {
  if (!format) return "The statement format has not been set. Set it under Payments settings before uploading.";
  const cols = Object.entries(format.columns ?? {})
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}: ${typeof v === "number" ? `column ${v}` : `"${v}"`}`)
    .join(", ");
  const delimiter = format.delimiter === "\t" ? "tab" : (format.delimiter ?? ",");
  return `Delimiter ${delimiter === "," ? "comma" : delimiter}, ${format.hasHeader === false ? "no header row" : "header row first"}, dates as ${format.dateFormat ?? "YYYY-MM-DD"}. ${cols}`;
}

/* ---------- provider credentials (P-11) ---------- */

export interface CredentialField {
  name: string;
  label: string;
  kind: "text" | "secret" | "select" | "bool";
  options?: readonly { value: string; label: string }[];
  optional?: boolean;
  hint?: string;
}

const CURRENCY: CredentialField = { name: "currency", label: "Currency", kind: "text", hint: "Three letters, like KES." };

export const CREDENTIAL_FIELDS: Record<"mpesa" | "bank" | "card", { label: string; fields: readonly CredentialField[] }> = {
  mpesa: {
    label: "M-Pesa (Daraja)",
    fields: [
      { name: "environment", label: "Environment", kind: "select", options: [{ value: "sandbox", label: "Sandbox" }, { value: "production", label: "Production" }] },
      { name: "shortcode", label: "Shortcode", kind: "text", hint: "The paybill number, or a till's head-office store number." },
      { name: "shortcodeType", label: "Shortcode type", kind: "select", options: [{ value: "paybill", label: "Paybill" }, { value: "till", label: "Till" }] },
      { name: "tillNumber", label: "Till number", kind: "text", optional: true, hint: "Only when it differs from the store number." },
      { name: "consumerKey", label: "Consumer key", kind: "secret" },
      { name: "consumerSecret", label: "Consumer secret", kind: "secret" },
      { name: "passkey", label: "Lipa na M-Pesa passkey", kind: "secret" },
      { name: "validationEnabled", label: "Reject payments to unknown account numbers at validation", kind: "bool", hint: "Needs the validation service enabled with Safaricom." },
      CURRENCY,
    ],
  },
  bank: {
    label: "Bank (generic API)",
    fields: [
      { name: "baseUrl", label: "Base URL", kind: "text", hint: "Must be https." },
      { name: "apiKey", label: "API key", kind: "secret" },
      { name: "signingSecret", label: "Signing secret", kind: "secret", hint: "At least 16 characters; the bank signs its notices with it." },
      { name: "accountNumber", label: "Collection account number", kind: "text" },
      CURRENCY,
    ],
  },
  card: {
    label: "Card (hosted checkout)",
    fields: [
      { name: "baseUrl", label: "Base URL", kind: "text", hint: "Must be https." },
      { name: "publicKey", label: "Public key", kind: "text" },
      { name: "secretKey", label: "Secret key", kind: "secret" },
      { name: "webhookSecret", label: "Webhook secret", kind: "secret", hint: "At least 16 characters." },
      CURRENCY,
    ],
  },
};

/** The credentials object to send from the typed fields: empty optional fields are left out; required ones are named when missing. */
export function credentialsFromForm(provider: keyof typeof CREDENTIAL_FIELDS, form: Record<string, string>): { ok: true; value: Record<string, unknown> } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const value: Record<string, unknown> = {};
  for (const f of CREDENTIAL_FIELDS[provider].fields) {
    const text = (form[f.name] ?? "").trim();
    if (f.kind === "bool") {
      value[f.name] = text === "true";
      continue;
    }
    if (text === "") {
      if (!f.optional && f.name !== "currency") problems.push(`${f.label} is required`);
      continue;
    }
    value[f.name] = f.name === "currency" ? text.toUpperCase() : text;
  }
  return problems.length ? { ok: false, problems } : { ok: true, value };
}

/** The URL a provider is told to call, built from the public base and the token (shown once). */
export function callbackUrls(provider: "mpesa" | "bank" | "card", base: string, token: string): { label: string; url: string }[] {
  const root = base.replace(/\/$/, "");
  return provider === "mpesa"
    ? ["validation", "confirmation", "stk"].map((kind) => ({ label: kind[0]!.toUpperCase() + kind.slice(1), url: `${root}/api/payments/mpesa/${token}/${kind}` }))
    : [{ label: "Events", url: `${root}/api/payments/${provider}/${token}/events` }];
}

/* ---------- the queue's date filter (P-05) ---------- */

/** The `from` and `to` days of the address as the instants the API filters on (both inclusive): whole days of the organization. A day that is not one is left out. */
export function queueRange(from: string | undefined, to: string | undefined, timeZone: string): { from?: Date; to?: Date } {
  return {
    ...(from && isDay(from) ? { from: startOfDayIn(from, timeZone) } : {}),
    ...(to && isDay(to) ? { to: endOfDayIn(to, timeZone) } : {}),
  };
}

/* ---------- API keys and webhooks (K-11) ---------- */

export const API_KEY_STATUS_TONES: Record<"active" | "expired" | "revoked", Tone> = { active: "success", expired: "warning", revoked: "outline" };
export const WEBHOOK_STATUS_TONES: Record<string, Tone> = { active: "success", paused: "warning", disabled: "destructive" };
export const DELIVERY_STATUS_TONES: Record<"pending" | "delivered" | "failed", Tone> = { pending: "info", delivered: "success", failed: "destructive" };

/** Expiry typed as a date (the end of that day in the organization's time zone), or null for none; a date in the past is refused. */
export function expiryFromDate(text: string, now: Date, timeZone: string): { ok: true; value: Date | null } | { ok: false; problem: string } {
  const t = text.trim();
  if (t === "") return { ok: true, value: null };
  if (!isDay(t)) return { ok: false, problem: "Enter the expiry as a date" };
  const date = endOfDayIn(t, timeZone);
  if (date.getTime() <= now.getTime()) return { ok: false, problem: "The expiry must be in the future" };
  return { ok: true, value: date };
}

/** The rate limit typed as text: a whole number of requests per minute from 1 to 10,000. */
export function rateLimitFrom(text: string): number | null {
  const n = Number(text.trim());
  return Number.isInteger(n) && n >= 1 && n <= 10_000 ? n : null;
}

/** A stored detail object as one line: its `reason`/`message` when it has one, else its short key: value pairs. */
export function detailText(detail: Record<string, unknown> | null | undefined): string {
  if (!detail) return "";
  for (const k of ["reason", "message", "error"]) {
    const v = detail[k];
    if (typeof v === "string" && v) return v;
  }
  return Object.entries(detail)
    .filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(", ");
}

/** A status line for a delivery that has not finished: attempts and next try. */
export function deliveryLine(d: { status: "pending" | "delivered" | "failed"; attempts: number; lastStatusCode: number | null; lastError: string | null }): string {
  const tries = `${d.attempts} ${d.attempts === 1 ? "attempt" : "attempts"}`;
  if (d.status === "delivered") return `Delivered after ${tries}`;
  const why = d.lastError ?? (d.lastStatusCode ? `HTTP ${d.lastStatusCode}` : "no answer yet");
  return `${d.status === "failed" ? "Gave up" : "Retrying"} after ${tries}: ${why}`;
}
