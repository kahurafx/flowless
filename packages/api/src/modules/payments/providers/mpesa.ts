import { z } from "zod";
import { maskValue } from "./crypto";
import type { HttpClient } from "./http";
import type { ParsedCallback, ProviderAdapter, PushRequest, PushResult, StatusResult } from "./types";
import { parseJson, parseMinor, toMsisdn } from "./util";

/*
 * M-Pesa, Daraja-shaped (P-01): C2B confirmation and validation, and STK push (Lipa na M-Pesa
 * Online). Daraja does not sign callbacks, so the secret in the callback URL (checked by the
 * caller) is the check. Money arrives as decimal text or a JSON number and becomes integer minor
 * units without floats. The STK payment is recorded under the CheckoutRequestID; the receipt
 * number stays in the raw payload (polling and reconciliation, P6-5 and P6-8, can read it there).
 */

export const mpesaCredentialsSchema = z.object({
  environment: z.enum(["sandbox", "production"]),
  /** The paybill number, or the head-office store number for a till. */
  shortcode: z.string().regex(/^\d{4,10}$/),
  shortcodeType: z.enum(["paybill", "till"]),
  /** A till's number (STK PartyB) when it differs from the store number. */
  tillNumber: z.string().regex(/^\d{4,10}$/).optional(),
  consumerKey: z.string().min(8).max(200),
  consumerSecret: z.string().min(8).max(200),
  /** The Lipa na M-Pesa online passkey. */
  passkey: z.string().min(8).max(300),
  /** Reject payments to account numbers that do not exist, at validation (P-03). Needs the validation service enabled with Safaricom. */
  validationEnabled: z.boolean().default(false),
  currency: z.string().regex(/^[A-Z]{3}$/).default("KES"),
});
export type MpesaCredentials = z.infer<typeof mpesaCredentialsSchema>;

const baseUrl = (c: MpesaCredentials) => (c.environment === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke");

/** Daraja timestamps (yyyyMMddHHmmss) are East Africa Time. */
function eatToDate(value: string | number): Date {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(value));
  if (!m) throw new Error(`"${value}" is not a Daraja timestamp`);
  return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+03:00`);
}

function stamp(now: Date): string {
  const eat = new Date(now.getTime() + 3 * 3600_000).toISOString(); // shifted so UTC fields read as EAT
  return eat.slice(0, 19).replace(/[-T:]/g, "");
}

async function accessToken(http: HttpClient, c: MpesaCredentials): Promise<string> {
  const basic = Buffer.from(`${c.consumerKey}:${c.consumerSecret}`).toString("base64");
  const res = await http({ method: "GET", url: `${baseUrl(c)}/oauth/v1/generate?grant_type=client_credentials`, headers: { authorization: `Basic ${basic}` }, retries: 2 });
  const token = (res.json as { access_token?: unknown } | undefined)?.access_token;
  if (res.status !== 200 || typeof token !== "string") throw new Error(`M-Pesa refused the access token request (${res.status})`);
  return token;
}

const password = (c: MpesaCredentials, timestamp: string) => Buffer.from(`${c.shortcode}${c.passkey}${timestamp}`).toString("base64");

const confirmationSchema = z.object({
  TransID: z.string().min(1),
  TransTime: z.union([z.string(), z.number()]),
  TransAmount: z.union([z.string(), z.number()]),
  BillRefNumber: z.string().optional(),
  MSISDN: z.string().optional(),
  FirstName: z.string().optional(),
  MiddleName: z.string().optional(),
  LastName: z.string().optional(),
});

const stkSchema = z.object({
  Body: z.object({
    stkCallback: z.object({
      CheckoutRequestID: z.string().min(1),
      ResultCode: z.union([z.number(), z.string()]),
      ResultDesc: z.string().default(""),
      CallbackMetadata: z.object({ Item: z.array(z.object({ Name: z.string(), Value: z.union([z.string(), z.number()]).optional() })) }).optional(),
    }),
  }),
});

export const mpesaAdapter: ProviderAdapter<MpesaCredentials> = {
  provider: "mpesa",
  label: "M-Pesa",
  channels: ["mpesa_c2b", "mpesa_stk"],
  credentialsSchema: mpesaCredentialsSchema as unknown as ProviderAdapter<MpesaCredentials>["credentialsSchema"],
  callbackKinds: ["validation", "confirmation", "stk"],

  mask: (c) => ({
    environment: c.environment,
    shortcode: maskValue(c.shortcode),
    shortcodeType: c.shortcodeType,
    ...(c.tillNumber ? { tillNumber: maskValue(c.tillNumber) } : {}),
    consumerKey: maskValue(c.consumerKey),
    consumerSecret: maskValue(c.consumerSecret),
    passkey: maskValue(c.passkey),
    validationEnabled: String(c.validationEnabled),
    currency: c.currency,
  }),

  // Daraja sends no signature; the URL secret is checked before this runs.
  verify: () => true,

  dedupeKey(request) {
    try {
      const body = parseJson(request.rawBody);
      if (request.kind === "stk") {
        const id = (body.Body as { stkCallback?: { CheckoutRequestID?: string } } | undefined)?.stkCallback?.CheckoutRequestID;
        return id ? `stk:${id}` : null;
      }
      return typeof body.TransID === "string" ? `c2b:${body.TransID}` : null;
    } catch {
      return null;
    }
  },

  readValidation(c, request) {
    const body = confirmationSchema.partial().parse(parseJson(request.rawBody));
    return { accountReference: body.BillRefNumber?.trim() || null, enabled: c.validationEnabled };
  },

  parse(c, request): ParsedCallback {
    const payload = parseJson(request.rawBody);
    if (request.kind === "confirmation") {
      const b = confirmationSchema.parse(payload);
      const name = [b.FirstName, b.MiddleName, b.LastName].filter(Boolean).join(" ");
      return {
        type: "payment",
        payment: {
          channel: "mpesa_c2b",
          providerReference: b.TransID,
          amount: parseMinor(b.TransAmount),
          currency: c.currency,
          accountReference: b.BillRefNumber ?? null,
          payerPhone: b.MSISDN ?? null,
          payerName: name || null,
          payload,
          occurredAt: eatToDate(b.TransTime),
          state: "received",
        },
      };
    }
    if (request.kind === "stk") {
      const cb = stkSchema.parse(payload).Body.stkCallback;
      if (String(cb.ResultCode) !== "0") {
        return { type: "push_failed", channel: "mpesa_stk", providerReference: cb.CheckoutRequestID, reason: `${cb.ResultCode}: ${cb.ResultDesc}` };
      }
      const item = (name: string) => cb.CallbackMetadata?.Item.find((i) => i.Name === name)?.Value;
      const amount = item("Amount");
      const date = item("TransactionDate");
      if (amount === undefined) throw new Error("STK callback has no Amount");
      const phone = item("PhoneNumber");
      const receipt = item("MpesaReceiptNumber");
      return {
        type: "payment",
        payment: {
          channel: "mpesa_stk",
          providerReference: cb.CheckoutRequestID,
          amount: parseMinor(amount),
          currency: c.currency,
          // The push was started with the account number; ingest keeps the initiated event's.
          payerPhone: phone === undefined ? null : String(phone),
          payload,
          occurredAt: date === undefined ? request.now : eatToDate(date),
          state: "received",
          // The M-Pesa receipt number is the same money's name in a C2B confirmation: remembered as an alias (P6-5).
          ...(receipt === undefined ? {} : { aliasReferences: [String(receipt)] }),
          via: "callback",
        },
      };
    }
    return { type: "ignored", reason: `Unknown M-Pesa callback ${request.kind}` };
  },

  acknowledge: (kind, outcome) =>
    outcome === "accepted"
      ? { status: 200, body: { ResultCode: kind === "validation" ? "0" : 0, ResultDesc: "Accepted" } }
      : { status: 200, body: { ResultCode: "C2B00012", ResultDesc: "Rejected" } },

  async initiatePush(http, c, req: PushRequest): Promise<PushResult> {
    if (req.amount % 100n !== 0n) throw new Error("M-Pesa STK push takes whole shillings only");
    const token = await accessToken(http, c);
    const timestamp = stamp(req.now);
    const till = c.shortcodeType === "till";
    const res = await http({
      method: "POST",
      url: `${baseUrl(c)}/mpesa/stkpush/v1/processrequest`,
      headers: { authorization: `Bearer ${token}` },
      body: {
        BusinessShortCode: c.shortcode,
        Password: password(c, timestamp),
        Timestamp: timestamp,
        TransactionType: till ? "CustomerBuyGoodsOnline" : "CustomerPayBillOnline",
        Amount: Number(req.amount / 100n),
        PartyA: toMsisdn(req.phone),
        PartyB: till ? (c.tillNumber ?? c.shortcode) : c.shortcode,
        PhoneNumber: toMsisdn(req.phone),
        CallBackURL: req.callbackUrl,
        AccountReference: req.accountReference.slice(0, 12),
        TransactionDesc: req.description.slice(0, 13) || "Payment",
      },
    });
    const body = (res.json ?? {}) as { ResponseCode?: string; CheckoutRequestID?: string; MerchantRequestID?: string; ResponseDescription?: string; errorMessage?: string };
    if (res.status !== 200 || body.ResponseCode !== "0" || !body.CheckoutRequestID) {
      throw new Error(`M-Pesa did not accept the push: ${body.errorMessage ?? body.ResponseDescription ?? res.status}`);
    }
    return { channel: "mpesa_stk", providerReference: body.CheckoutRequestID, detail: { merchantRequestId: body.MerchantRequestID ?? null } };
  },

  async queryStatus(http, c, providerReference, now): Promise<StatusResult> {
    const token = await accessToken(http, c);
    const timestamp = stamp(now);
    const res = await http({
      method: "POST",
      url: `${baseUrl(c)}/mpesa/stkpushquery/v1/query`,
      headers: { authorization: `Bearer ${token}` },
      body: { BusinessShortCode: c.shortcode, Password: password(c, timestamp), Timestamp: timestamp, CheckoutRequestID: providerReference },
      retries: 2,
    });
    const body = (res.json ?? {}) as { ResultCode?: string | number; ResultDesc?: string; errorCode?: string };
    // Daraja answers "still processing" with an error body.
    if (body.ResultCode === undefined || body.errorCode === "500.001.1001") return { state: "pending" };
    const ok = String(body.ResultCode) === "0";
    return { state: ok ? "succeeded" : "failed", reason: `${body.ResultCode}: ${body.ResultDesc ?? ""}`, detail: body as Record<string, unknown> };
  },
};
