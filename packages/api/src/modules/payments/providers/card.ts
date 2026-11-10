import { z } from "zod";
import { maskValue } from "./crypto";
import type { ProviderAdapter, StatusResult } from "./types";
import { hmacHex, parseJson, safeEqual } from "./util";

/*
 * Card through a hosted checkout, generic (P-01): the customer pays on the processor's page, the
 * processor posts `charge.succeeded` / `charge.failed` to `/events` signed as
 * `x-card-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` (rejected when
 * older than five minutes), amounts are integer minor units, and the account number travels in
 * `data.metadata.account_reference`. Card details never reach Flowless.
 */

export const cardCredentialsSchema = z.object({
  baseUrl: z.url().refine((u) => u.startsWith("https://"), "Must be https"),
  publicKey: z.string().min(8).max(300),
  secretKey: z.string().min(8).max(300),
  webhookSecret: z.string().min(16).max(300),
  currency: z.string().regex(/^[A-Z]{3}$/).default("KES"),
});
export type CardCredentials = z.infer<typeof cardCredentialsSchema>;

const TOLERANCE_MS = 5 * 60_000;

const event = z.object({
  id: z.string().min(1),
  type: z.string(),
  data: z.object({
    reference: z.string().min(1),
    amount_minor: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
    currency: z.string().optional(),
    metadata: z.object({ account_reference: z.string().optional() }).partial().optional(),
    customer: z.object({ name: z.string().optional(), phone: z.string().optional() }).partial().optional(),
    created: z.number().int().optional(),
    failure_reason: z.string().optional(),
  }),
});

export const cardAdapter: ProviderAdapter<CardCredentials> = {
  provider: "card",
  label: "Card",
  channels: ["card"],
  credentialsSchema: cardCredentialsSchema as unknown as ProviderAdapter<CardCredentials>["credentialsSchema"],
  callbackKinds: ["events"],
  mask: (c) => ({ baseUrl: c.baseUrl, publicKey: maskValue(c.publicKey), secretKey: maskValue(c.secretKey), webhookSecret: maskValue(c.webhookSecret), currency: c.currency }),

  verify: (c, request) => {
    const header = request.headers["x-card-signature"];
    if (!header) return false;
    const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=", 2) as [string, string]));
    const t = Number(parts.t);
    if (!Number.isFinite(t) || !parts.v1) return false;
    if (Math.abs(request.now.getTime() - t * 1000) > TOLERANCE_MS) return false;
    return safeEqual(parts.v1.toLowerCase(), hmacHex(c.webhookSecret, `${parts.t}.${request.rawBody}`));
  },

  dedupeKey(request) {
    try {
      const id = parseJson(request.rawBody).id;
      return typeof id === "string" ? `card:${id}` : null;
    } catch {
      return null;
    }
  },

  parse(c, request) {
    const payload = parseJson(request.rawBody);
    const e = event.parse(payload);
    if (e.type === "charge.failed") return { type: "push_failed", channel: "card", providerReference: e.data.reference, reason: e.data.failure_reason ?? "Charge failed" };
    if (e.type !== "charge.succeeded") return { type: "ignored", reason: `Unhandled card event ${e.type}` };
    return {
      type: "payment",
      payment: {
        channel: "card",
        providerReference: e.data.reference,
        amount: BigInt(e.data.amount_minor),
        currency: e.data.currency ?? c.currency,
        accountReference: e.data.metadata?.account_reference ?? null,
        payerName: e.data.customer?.name ?? null,
        payerPhone: e.data.customer?.phone ?? null,
        payload,
        occurredAt: e.data.created ? new Date(e.data.created * 1000) : request.now,
        state: "received",
      },
    };
  },

  acknowledge: (_kind, outcome) => ({ status: outcome === "accepted" ? 200 : 400, body: { received: outcome === "accepted" } }),

  async queryStatus(http, c, providerReference): Promise<StatusResult> {
    const res = await http({ method: "GET", url: `${c.baseUrl.replace(/\/$/, "")}/charges/${encodeURIComponent(providerReference)}`, headers: { authorization: `Bearer ${c.secretKey}` }, retries: 2 });
    const status = (res.json as { status?: string } | undefined)?.status;
    if (res.status !== 200 || !status) throw new Error(`Card status query failed (${res.status})`);
    if (status === "succeeded") return { state: "succeeded", reason: status, detail: res.json as Record<string, unknown> };
    if (status === "failed") return { state: "failed", reason: status, detail: res.json as Record<string, unknown> };
    return { state: "pending" };
  },
};
