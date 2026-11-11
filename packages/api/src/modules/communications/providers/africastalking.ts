import { z } from "zod";
import { maskValue } from "./crypto";
import type { CallbackRequest, ParsedReceipt, SmsAdapter } from "./types";

/*
 * Africa's Talking SMS (N-02), written against the documented shapes (no live sandbox in CI).
 * Send: POST <base>/version1/messaging/bulk with header `apiKey` and a JSON body
 * `{ username, message, senderId?, phoneNumbers: ["+254..."] }`; the answer is
 * `{ SMSMessageData: { Message, Recipients: [{ statusCode, number, cost: "KES 0.8000", status, messageId }] } }`.
 * Status codes 100 to 102 mean processed, sent or queued; 4xx and 5xx codes are refusals
 * (401 risk hold, 402 invalid sender id, 403 invalid number, 404 unsupported number, 405
 * insufficient balance, 406 blacklisted, 407 could not route, 500 to 502 provider faults).
 * Delivery reports: a form-encoded POST `id=<messageId>&status=<Success|Failed|Sent|Submitted|Buffered|Rejected>&phoneNumber&networkCode&failureReason&retryCount`.
 * Africa's Talking does not sign delivery reports, so authenticity is the long random secret in the
 * callback URL, compared in constant time (the route handler); the adapter adds no signature check.
 * Africa's Talking has no per-message status query, so there is no `queryStatus`: a message with no
 * report after the configured wait is failed visibly by the polling backstop.
 */
export const africasTalkingCredentials = z.object({
  username: z.string().trim().min(1),
  apiKey: z.string().trim().min(8),
  senderId: z.string().trim().max(11).optional(),
  sandbox: z.boolean().default(false),
  /** Minor units one SMS is expected to cost; the wallet must cover it before a send. */
  estimatedCost: z.number().int().min(0).default(100),
  currency: z.string().regex(/^[A-Z]{3}$/).default("KES"),
});
export type AfricasTalkingCredentials = z.infer<typeof africasTalkingCredentials>;

const baseUrl = (c: AfricasTalkingCredentials) => (c.sandbox ? "https://api.sandbox.africastalking.com" : "https://api.africastalking.com");

/** "KES 0.8000" -> { currency: "KES", cost: 80n } (two minor digits, rounded up so the wallet never under-charges). */
export function parseProviderCost(text: unknown): { currency: string; cost: bigint } | null {
  const match = /^([A-Z]{3})\s+(\d+)(?:\.(\d+))?$/.exec(typeof text === "string" ? text.trim() : "");
  if (!match) return null;
  const fraction = (match[3] ?? "").padEnd(2, "0");
  let cost = BigInt(match[2]! + fraction.slice(0, 2));
  if (/[1-9]/.test(fraction.slice(2))) cost += 1n;
  return { currency: match[1]!, cost };
}

const recipient = z.object({ statusCode: z.number(), number: z.string().optional(), cost: z.string().optional(), status: z.string().optional(), messageId: z.string().optional() });
const sendResponse = z.object({ SMSMessageData: z.object({ Message: z.string().optional(), Recipients: z.array(recipient) }) });

const RETRYABLE_CODES = new Set([401, 405, 407, 500, 501, 502]);

function formBody(rawBody: string): Record<string, string> {
  const trimmed = rawBody.trim();
  if (trimmed.startsWith("{")) {
    const value: unknown = JSON.parse(trimmed);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Callback body is not an object");
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, String(v)]));
  }
  return Object.fromEntries(new URLSearchParams(trimmed));
}

const OUTCOMES: Record<string, ParsedReceipt["outcome"]> = {
  success: "delivered",
  failed: "failed",
  rejected: "failed",
  sent: "accepted",
  submitted: "accepted",
  buffered: "accepted",
};

export const africasTalkingAdapter: SmsAdapter<AfricasTalkingCredentials> = {
  provider: "africastalking",
  label: "Africa's Talking",
  credentialsSchema: africasTalkingCredentials,
  callbackKinds: ["delivery", "inbound"],
  mask: (c) => ({ username: c.username, apiKey: maskValue(c.apiKey), senderId: c.senderId ?? "", sandbox: String(c.sandbox) }),
  estimate: (c) => ({ amount: BigInt(c.estimatedCost), currency: c.currency }),
  verify: () => true,
  parseReceipts(_credentials, request: CallbackRequest) {
    const body = formBody(request.rawBody);
    const id = body.id;
    const status = (body.status ?? "").toLowerCase();
    if (!id || !status) throw new Error("Delivery report has no id or status");
    const outcome = OUTCOMES[status] ?? "other";
    return [{ providerReference: id, outcome, detail: body.failureReason ?? body.status ?? "", dedupeKey: `${id}:${status}:${body.retryCount ?? "0"}`, raw: body }];
  },
  // Incoming messages: a form-encoded POST `from=+254...&to=<shortcode>&text=STOP&date&id&linkId`.
  parseInbound(_credentials, request: CallbackRequest) {
    const body = formBody(request.rawBody);
    if (!body.from || body.text === undefined) throw new Error("Inbound message has no sender or text");
    return [{ from: body.from, text: body.text, dedupeKey: body.id ?? `${body.from}:${body.date ?? ""}:${body.text}` }];
  },
  acknowledge: (outcome) => (outcome === "accepted" ? { status: 200, body: { ok: true } } : { status: 401, body: { error: "unauthorized" } }),
  async send(http, c, request) {
    const response = await http({
      method: "POST",
      url: `${baseUrl(c)}/version1/messaging/bulk`,
      headers: { apiKey: c.apiKey, accept: "application/json" },
      body: { username: c.username, message: request.body, ...(c.senderId ? { senderId: c.senderId } : {}), phoneNumbers: [`+${request.to}`] },
    });
    if (response.status >= 500) return { kind: "rejected", retryable: true, reason: `Africa's Talking answered ${response.status}`, detail: { status: response.status } };
    if (response.status === 401 || response.status === 403) return { kind: "rejected", retryable: false, reason: "Africa's Talking refused the credentials", detail: { status: response.status } };
    const parsed = sendResponse.safeParse(response.json);
    if (!parsed.success || parsed.data.SMSMessageData.Recipients.length !== 1) {
      return { kind: "rejected", retryable: true, reason: `Unreadable answer from Africa's Talking (${response.status})`, detail: { status: response.status } };
    }
    const r = parsed.data.SMSMessageData.Recipients[0]!;
    if (r.statusCode >= 100 && r.statusCode <= 102 && r.messageId) {
      const cost = parseProviderCost(r.cost);
      return { kind: "accepted", providerReference: r.messageId, cost: cost?.cost ?? null, currency: cost?.currency ?? null, detail: { statusCode: r.statusCode, status: r.status ?? "" } };
    }
    return { kind: "rejected", retryable: RETRYABLE_CODES.has(r.statusCode), reason: `Africa's Talking: ${r.status ?? "rejected"} (${r.statusCode})`, detail: { statusCode: r.statusCode } };
  },
};
