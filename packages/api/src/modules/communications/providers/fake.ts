import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parseJsonObject } from "./util";
import type { SmsAdapter, StatusResult } from "./types";

/*
 * The fake SMS provider (N-02): records what would be sent and never leaves the process. For
 * development, seeds and tests. Tests steer it through `fakeSms`: `behavior` decides each send,
 * `statuses` answers status queries. Delivery reports are JSON: `{ id, status: "delivered" | "failed" | "accepted", reason? }`.
 */
export const fakeCredentials = z.object({
  /** Minor units charged per message. */
  unitCost: z.number().int().min(0).default(80),
  currency: z.string().regex(/^[A-Z]{3}$/).default("KES"),
});
export type FakeCredentials = z.infer<typeof fakeCredentials>;

export interface FakeSent {
  to: string;
  body: string;
  messageId: string;
  providerReference: string;
}

type Behavior = "accept" | "throw" | "reject_retryable" | "reject_permanent";

export const fakeSms: {
  sent: FakeSent[];
  behavior: (to: string, attempt: number) => Behavior;
  statuses: Map<string, StatusResult>;
  /** What the fake says its balance is (null: it cannot say). */
  providerBalance: { amount: bigint; currency: string } | null;
  reset(): void;
} = {
  sent: [],
  behavior: () => "accept",
  statuses: new Map(),
  providerBalance: null,
  reset() {
    this.providerBalance = null;
    this.sent = [];
    this.behavior = () => "accept";
    this.statuses = new Map();
  },
};

const attempts = new Map<string, number>();

export const fakeAdapter: SmsAdapter<FakeCredentials> = {
  provider: "fake",
  label: "Fake SMS",
  credentialsSchema: fakeCredentials,
  callbackKinds: ["delivery", "inbound"],
  mask: (c) => ({ unitCost: String(c.unitCost), currency: c.currency }),
  estimate: (c) => ({ amount: BigInt(c.unitCost), currency: c.currency }),
  verify: () => true,
  parseReceipts(_credentials, request) {
    const body = parseJsonObject(request.rawBody);
    const id = String(body.id ?? "");
    const status = String(body.status ?? "");
    if (!id || !["delivered", "failed", "accepted"].includes(status)) throw new Error("Unreadable delivery report");
    return [{ providerReference: id, outcome: status as "delivered" | "failed" | "accepted", detail: String(body.reason ?? ""), dedupeKey: `${id}:${status}`, raw: body }];
  },
  parseInbound(_credentials, request) {
    const body = parseJsonObject(request.rawBody);
    const from = String(body.from ?? "");
    if (!from || typeof body.text !== "string") throw new Error("Unreadable inbound message");
    return [{ from, text: body.text, dedupeKey: String(body.id ?? `${from}:${body.text}`) }];
  },
  acknowledge: (outcome) => (outcome === "accepted" ? { status: 200, body: { ok: true } } : { status: 401, body: { error: "unauthorized" } }),
  async send(_http, c, request) {
    const attempt = (attempts.get(request.messageId) ?? 0) + 1;
    attempts.set(request.messageId, attempt);
    const behavior = fakeSms.behavior(request.to, attempt);
    if (behavior === "throw") throw new Error("Fake provider: network down");
    if (behavior === "reject_retryable") return { kind: "rejected", retryable: true, reason: "Fake provider: route unavailable", detail: {} };
    if (behavior === "reject_permanent") return { kind: "rejected", retryable: false, reason: "Fake provider: invalid number", detail: {} };
    const providerReference = `fake-${randomUUID()}`;
    fakeSms.sent.push({ to: request.to, body: request.body, messageId: request.messageId, providerReference });
    return { kind: "accepted", providerReference, cost: BigInt(c.unitCost), currency: c.currency, detail: {} };
  },
  async queryBalance() {
    return fakeSms.providerBalance;
  },
  async queryStatus(_http, _c, providerReference) {
    return fakeSms.statuses.get(providerReference) ?? { state: "pending" };
  },
};
