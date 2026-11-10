import { z } from "zod";
import { maskValue } from "./crypto";
import type { ProviderAdapter, StatusResult } from "./types";
import { hmacHex, parseJson, parseMinor, safeEqual } from "./util";

/*
 * One bank, API-shaped and deliberately generic (P-01): the bank posts a JSON credit notice to
 * `/events` signed with HMAC-SHA256 of the raw body in `x-signature` (hex), and answers
 * `GET {baseUrl}/transactions/{reference}` with `{ status }` for polling. A real bank is wired
 * by adjusting the field names in `notice` and the two URLs; the interface does not change.
 */

export const bankCredentialsSchema = z.object({
  baseUrl: z.url().refine((u) => u.startsWith("https://"), "Must be https"),
  apiKey: z.string().min(8).max(300),
  /** Shared secret the bank signs its notices with. */
  signingSecret: z.string().min(16).max(300),
  /** The collection account the bank credits. */
  accountNumber: z.string().min(3).max(40),
  currency: z.string().regex(/^[A-Z]{3}$/).default("KES"),
});
export type BankCredentials = z.infer<typeof bankCredentialsSchema>;

const notice = z.object({
  eventId: z.string().min(1),
  reference: z.string().min(1),
  /** Decimal text in major units. */
  amount: z.string(),
  currency: z.string().optional(),
  accountReference: z.string().optional(),
  payerName: z.string().optional(),
  payerPhone: z.string().optional(),
  status: z.enum(["completed", "failed"]),
  timestamp: z.string(),
});

export const bankAdapter: ProviderAdapter<BankCredentials> = {
  provider: "bank",
  label: "Bank",
  channels: ["bank"],
  credentialsSchema: bankCredentialsSchema as unknown as ProviderAdapter<BankCredentials>["credentialsSchema"],
  callbackKinds: ["events"],
  mask: (c) => ({ baseUrl: c.baseUrl, apiKey: maskValue(c.apiKey), signingSecret: maskValue(c.signingSecret), accountNumber: maskValue(c.accountNumber), currency: c.currency }),

  verify: (c, request) => {
    const given = request.headers["x-signature"];
    return !!given && safeEqual(given.toLowerCase(), hmacHex(c.signingSecret, request.rawBody));
  },

  dedupeKey(request) {
    try {
      const id = parseJson(request.rawBody).eventId;
      return typeof id === "string" ? `bank:${id}` : null;
    } catch {
      return null;
    }
  },

  parse(c, request) {
    const payload = parseJson(request.rawBody);
    const n = notice.parse(payload);
    if (n.status === "failed") return { type: "ignored", reason: `Bank reported ${n.reference} as failed` };
    return {
      type: "payment",
      payment: {
        channel: "bank",
        providerReference: n.reference,
        amount: parseMinor(n.amount),
        currency: n.currency ?? c.currency,
        accountReference: n.accountReference ?? null,
        payerName: n.payerName ?? null,
        payerPhone: n.payerPhone ?? null,
        payload,
        occurredAt: new Date(n.timestamp),
        state: "received",
      },
    };
  },

  acknowledge: (_kind, outcome) => ({ status: outcome === "accepted" ? 200 : 400, body: { received: outcome === "accepted" } }),

  async queryStatus(http, c, providerReference): Promise<StatusResult> {
    const res = await http({ method: "GET", url: `${c.baseUrl.replace(/\/$/, "")}/transactions/${encodeURIComponent(providerReference)}`, headers: { authorization: `Bearer ${c.apiKey}` }, retries: 2 });
    if (res.status === 404) return { state: "failed", reason: "The bank has no such transaction", detail: {} };
    const status = (res.json as { status?: string } | undefined)?.status;
    if (res.status !== 200 || !status) throw new Error(`Bank status query failed (${res.status})`);
    if (status === "completed") return { state: "succeeded", reason: "completed", detail: res.json as Record<string, unknown> };
    if (status === "failed") return { state: "failed", reason: "failed", detail: res.json as Record<string, unknown> };
    return { state: "pending" };
  },
};
