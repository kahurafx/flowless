import { describe, expect, it } from "vitest";
import { bankAdapter, type BankCredentials } from "./bank";
import { cardAdapter, type CardCredentials } from "./card";
import type { HttpClient, HttpRequest } from "./http";
import { mpesaAdapter, type MpesaCredentials } from "./mpesa";
import type { CallbackRequest } from "./types";
import { formatMajor, hmacHex, parseMinor } from "./util";

const now = new Date("2026-11-11T09:00:00Z");
const req = (kind: string, body: unknown, headers: Record<string, string> = {}): CallbackRequest => ({ kind, rawBody: typeof body === "string" ? body : JSON.stringify(body), headers, now });

/** Records requests and answers from a script: no network in tests. */
function fakeHttp(answers: ((r: HttpRequest) => { status: number; json?: unknown })[]) {
  const calls: HttpRequest[] = [];
  const http: HttpClient = async (r) => {
    calls.push(r);
    const answer = answers[calls.length - 1] ?? answers.at(-1)!;
    return { status: answer(r).status, json: answer(r).json };
  };
  return { http, calls };
}

describe("money text", () => {
  it("parses exactly, without floats", () => {
    expect(parseMinor("10")).toBe(1000n);
    expect(parseMinor("10.5")).toBe(1050n);
    expect(parseMinor(1234.56)).toBe(123456n);
    expect(parseMinor("0.10")).toBe(10n);
    expect(parseMinor("1.500")).toBe(150n);
    expect(() => parseMinor("1.505")).toThrow("decimals");
    expect(() => parseMinor("-1")).toThrow();
    expect(() => parseMinor("abc")).toThrow();
    expect(formatMajor(123456n)).toBe("1234.56");
    expect(formatMajor(5n)).toBe("0.05");
  });
});

const mpesa: MpesaCredentials = {
  environment: "sandbox",
  shortcode: "174379",
  shortcodeType: "paybill",
  consumerKey: "consumer-key-123",
  consumerSecret: "consumer-secret-456",
  passkey: "passkey-passkey-789",
  validationEnabled: true,
  currency: "KES",
};

describe("M-Pesa adapter", () => {
  const c2b = { TransactionType: "Pay Bill", TransID: "RKTQDM7W6S", TransTime: "20260511143015", TransAmount: "1250.50", BusinessShortCode: "174379", BillRefNumber: "ac-1001", MSISDN: "254708374149", FirstName: "Jane", LastName: "Wanjiru" };

  it("normalizes a C2B confirmation to integer minor units and EAT time", () => {
    const parsed = mpesaAdapter.parse(mpesa, req("confirmation", c2b));
    expect(parsed).toMatchObject({
      type: "payment",
      payment: { channel: "mpesa_c2b", providerReference: "RKTQDM7W6S", amount: 125050n, currency: "KES", accountReference: "ac-1001", payerPhone: "254708374149", payerName: "Jane Wanjiru", state: "received" },
    });
    if (parsed.type !== "payment") throw new Error("expected payment");
    expect(parsed.payment.occurredAt?.toISOString()).toBe("2026-05-11T11:30:15.000Z");
    expect(parsed.payment.payload).toEqual(c2b);
  });

  it("dedupes on the transaction id and reads the validation account", () => {
    expect(mpesaAdapter.dedupeKey(req("confirmation", c2b))).toBe("c2b:RKTQDM7W6S");
    expect(mpesaAdapter.dedupeKey(req("confirmation", "not json"))).toBeNull();
    expect(mpesaAdapter.readValidation!(mpesa, req("validation", c2b))).toEqual({ accountReference: "ac-1001", enabled: true });
    expect(mpesaAdapter.acknowledge("validation", "rejected").body).toEqual({ ResultCode: "C2B00012", ResultDesc: "Rejected" });
    expect(mpesaAdapter.acknowledge("confirmation", "accepted").body).toEqual({ ResultCode: 0, ResultDesc: "Accepted" });
  });

  const stk = (code: number, items = true) => ({
    Body: { stkCallback: { MerchantRequestID: "m1", CheckoutRequestID: "ws_CO_1", ResultCode: code, ResultDesc: code ? "Request cancelled by user" : "OK", ...(items ? { CallbackMetadata: { Item: [{ Name: "Amount", Value: 100 }, { Name: "MpesaReceiptNumber", Value: "NLJ7RT61SV" }, { Name: "TransactionDate", Value: 20260511143015 }, { Name: "PhoneNumber", Value: 254708374149 }] } } : {}) } },
  });

  it("reads an STK success under the CheckoutRequestID and a failure as push_failed", () => {
    expect(mpesaAdapter.parse(mpesa, req("stk", stk(0)))).toMatchObject({ type: "payment", payment: { channel: "mpesa_stk", providerReference: "ws_CO_1", amount: 10000n, payerPhone: "254708374149" } });
    expect(mpesaAdapter.parse(mpesa, req("stk", stk(1032, false)))).toEqual({ type: "push_failed", channel: "mpesa_stk", providerReference: "ws_CO_1", reason: "1032: Request cancelled by user" });
    expect(mpesaAdapter.dedupeKey(req("stk", stk(0)))).toBe("stk:ws_CO_1");
  });

  it("initiates a push with a token, the Daraja password and whole shillings", async () => {
    const { http, calls } = fakeHttp([
      () => ({ status: 200, json: { access_token: "tok" } }),
      () => ({ status: 200, json: { ResponseCode: "0", CheckoutRequestID: "ws_CO_9", MerchantRequestID: "m9" } }),
    ]);
    const result = await mpesaAdapter.initiatePush!(http, mpesa, { amount: 15000n, currency: "KES", phone: "0708374149", accountReference: "AC-1001", description: "Water bill", callbackUrl: "https://x.test/cb", now });
    expect(result).toEqual({ channel: "mpesa_stk", providerReference: "ws_CO_9", detail: { merchantRequestId: "m9" } });
    expect(calls[0]!.headers!.authorization).toBe(`Basic ${Buffer.from("consumer-key-123:consumer-secret-456").toString("base64")}`);
    const body = calls[1]!.body as Record<string, unknown>;
    expect(calls[1]!.retries).toBeUndefined(); // a push is never repeated
    expect(body).toMatchObject({ BusinessShortCode: "174379", Amount: 150, PartyA: "254708374149", PartyB: "174379", TransactionType: "CustomerPayBillOnline", CallBackURL: "https://x.test/cb", Timestamp: "20261111120000" });
    expect(body.Password).toBe(Buffer.from(`174379passkey-passkey-789${body.Timestamp}`).toString("base64"));
  });

  it("uses the till transaction type and refuses cents and a refusal from Safaricom", async () => {
    const till = { ...mpesa, shortcodeType: "till" as const, tillNumber: "5551234" };
    const { http, calls } = fakeHttp([() => ({ status: 200, json: { access_token: "t" } }), () => ({ status: 200, json: { ResponseCode: "1", errorMessage: "Bad" } })]);
    await expect(mpesaAdapter.initiatePush!(http, till, { amount: 15050n, currency: "KES", phone: "254708374149", accountReference: "A", description: "x", callbackUrl: "u", now })).rejects.toThrow("whole shillings");
    await expect(mpesaAdapter.initiatePush!(http, till, { amount: 15000n, currency: "KES", phone: "254708374149", accountReference: "A", description: "x", callbackUrl: "u", now })).rejects.toThrow("did not accept");
    expect(calls[1]!.body).toMatchObject({ TransactionType: "CustomerBuyGoodsOnline", PartyB: "5551234" });
  });

  it("queries status: success, failure, still processing", async () => {
    const answer = (json: unknown) => fakeHttp([() => ({ status: 200, json: { access_token: "t" } }), () => ({ status: 200, json })]).http;
    expect(await mpesaAdapter.queryStatus!(answer({ ResultCode: "0", ResultDesc: "ok" }), mpesa, "ws", now)).toMatchObject({ state: "succeeded" });
    expect(await mpesaAdapter.queryStatus!(answer({ ResultCode: "1032", ResultDesc: "cancelled" }), mpesa, "ws", now)).toMatchObject({ state: "failed", reason: "1032: cancelled" });
    expect(await mpesaAdapter.queryStatus!(answer({ errorCode: "500.001.1001" }), mpesa, "ws", now)).toEqual({ state: "pending" });
  });

  it("masks every secret", () => {
    const masked = mpesaAdapter.mask(mpesa);
    expect(JSON.stringify(masked)).not.toContain("consumer-secret-456");
    expect(JSON.stringify(masked)).not.toContain("passkey-passkey");
    expect(masked.consumerSecret).toBe("••••-456");
  });
});

const bank: BankCredentials = { baseUrl: "https://bank.test/api", apiKey: "api-key-12345", signingSecret: "signing-secret-0123456789", accountNumber: "0011223344", currency: "KES" };
const bankNotice = { eventId: "e1", reference: "FT26315ABCD", amount: "2500.00", accountReference: "AC-7", payerName: "Peter", status: "completed", timestamp: "2026-11-11T08:00:00Z" };

describe("Bank adapter", () => {
  it("verifies the HMAC of the raw body and normalizes the notice", () => {
    const raw = JSON.stringify(bankNotice);
    const sig = hmacHex(bank.signingSecret, raw);
    expect(bankAdapter.verify(bank, req("events", raw, { "x-signature": sig }))).toBe(true);
    expect(bankAdapter.verify(bank, req("events", raw + " ", { "x-signature": sig }))).toBe(false);
    expect(bankAdapter.verify(bank, req("events", raw, { "x-signature": "00" + sig.slice(2) }))).toBe(false);
    expect(bankAdapter.verify(bank, req("events", raw))).toBe(false);
    expect(bankAdapter.parse(bank, req("events", raw))).toMatchObject({ type: "payment", payment: { channel: "bank", providerReference: "FT26315ABCD", amount: 250000n, accountReference: "AC-7", currency: "KES" } });
    expect(bankAdapter.parse(bank, req("events", { ...bankNotice, status: "failed" })).type).toBe("ignored");
    expect(bankAdapter.dedupeKey(req("events", raw))).toBe("bank:e1");
  });

  it("queries a transaction with the API key", async () => {
    const { http, calls } = fakeHttp([() => ({ status: 200, json: { status: "completed" } })]);
    expect(await bankAdapter.queryStatus!(http, bank, "FT 1", now)).toMatchObject({ state: "succeeded" });
    expect(calls[0]).toMatchObject({ url: "https://bank.test/api/transactions/FT%201", headers: { authorization: "Bearer api-key-12345" } });
  });
});

const card: CardCredentials = { baseUrl: "https://pay.test", publicKey: "pk_test_12345", secretKey: "sk_test_12345", webhookSecret: "whsec_0123456789abcdef", currency: "KES" };
const cardEvent = { id: "evt_1", type: "charge.succeeded", data: { reference: "ch_77", amount_minor: 99900, currency: "KES", metadata: { account_reference: "AC-9" }, customer: { name: "Amina" }, created: 1_794_000_000 } };

describe("Card adapter", () => {
  const sign = (raw: string, t: number, secret = card.webhookSecret) => `t=${t},v1=${hmacHex(secret, `${t}.${raw}`)}`;
  const t = Math.floor(now.getTime() / 1000);

  it("verifies timestamp and signature, rejects replays and forgeries", () => {
    const raw = JSON.stringify(cardEvent);
    expect(cardAdapter.verify(card, req("events", raw, { "x-card-signature": sign(raw, t) }))).toBe(true);
    expect(cardAdapter.verify(card, req("events", raw, { "x-card-signature": sign(raw, t - 3600) }))).toBe(false);
    expect(cardAdapter.verify(card, req("events", raw, { "x-card-signature": sign(raw, t, "wrong-secret-0123456789") }))).toBe(false);
    expect(cardAdapter.verify(card, req("events", raw, { "x-card-signature": "garbage" }))).toBe(false);
    expect(cardAdapter.verify(card, req("events", raw))).toBe(false);
  });

  it("normalizes a charge, a failure and an unrelated event", () => {
    expect(cardAdapter.parse(card, req("events", cardEvent))).toMatchObject({ type: "payment", payment: { channel: "card", providerReference: "ch_77", amount: 99900n, accountReference: "AC-9", payerName: "Amina" } });
    expect(cardAdapter.parse(card, req("events", { ...cardEvent, type: "charge.failed" }))).toMatchObject({ type: "push_failed", channel: "card", providerReference: "ch_77" });
    expect(cardAdapter.parse(card, req("events", { ...cardEvent, type: "customer.created" })).type).toBe("ignored");
  });
});
