import { describe, expect, it } from "vitest";
import { africasTalkingAdapter as at, parseProviderCost } from "./africastalking";
import type { HttpClient } from "./http";

const creds = at.credentialsSchema.parse({ username: "sandbox", apiKey: "abcdefgh12345678" });
const request = { to: "254712345678", body: "hi", messageId: "m1", now: new Date() };
const answer = (status: number, json: unknown): HttpClient => async () => ({ status, json });
const recipients = (r: object) => ({ SMSMessageData: { Message: "Sent to 1/1", Recipients: [r] } });

describe("Africa's Talking adapter (N-02)", () => {
  it("reads provider cost in minor units, rounding up", () => {
    expect(parseProviderCost("KES 0.8000")).toEqual({ currency: "KES", cost: 80n });
    expect(parseProviderCost("KES 0.8025")).toEqual({ currency: "KES", cost: 81n });
    expect(parseProviderCost("KES 2")).toEqual({ currency: "KES", cost: 200n });
    expect(parseProviderCost("free")).toBeNull();
  });

  it("sends the documented request and reads an accepted answer", async () => {
    let seen: Parameters<HttpClient>[0] | undefined;
    const http: HttpClient = async (r) => ((seen = r), { status: 201, json: recipients({ statusCode: 101, number: "+254712345678", cost: "KES 0.8000", status: "Success", messageId: "ATXid_1" }) });
    const result = await at.send(http, creds, request);
    expect(result).toMatchObject({ kind: "accepted", providerReference: "ATXid_1", cost: 80n, currency: "KES" });
    expect(seen).toMatchObject({ method: "POST", url: "https://api.africastalking.com/version1/messaging/bulk", headers: { apiKey: "abcdefgh12345678" }, body: { username: "sandbox", phoneNumbers: ["+254712345678"] } });
  });

  it("separates retryable from permanent refusals", async () => {
    expect(await at.send(answer(201, recipients({ statusCode: 403, status: "InvalidPhoneNumber" })), creds, request)).toMatchObject({ kind: "rejected", retryable: false });
    expect(await at.send(answer(201, recipients({ statusCode: 405, status: "InsufficientBalance" })), creds, request)).toMatchObject({ kind: "rejected", retryable: true });
    expect(await at.send(answer(503, undefined), creds, request)).toMatchObject({ kind: "rejected", retryable: true });
    expect(await at.send(answer(401, undefined), creds, request)).toMatchObject({ kind: "rejected", retryable: false });
  });

  it("reads form-encoded delivery reports", () => {
    const parse = (rawBody: string) => at.parseReceipts(creds, { kind: "delivery", rawBody, headers: {}, now: new Date() })[0]!;
    expect(parse("id=ATXid_1&status=Success&phoneNumber=%2B254712345678")).toMatchObject({ providerReference: "ATXid_1", outcome: "delivered" });
    expect(parse("id=ATXid_1&status=Failed&failureReason=UserInBlacklist")).toMatchObject({ outcome: "failed", detail: "UserInBlacklist" });
    expect(parse("id=ATXid_1&status=Buffered")).toMatchObject({ outcome: "accepted" });
    expect(() => parse("status=Success")).toThrow();
  });

  it("masks the api key", () => {
    expect(at.mask(creds).apiKey).toBe("••••5678");
  });
});
