import { apiKey, auditLog, exception, webhookAttempt, webhookDelivery, webhookEndpoint, withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { and, desc, eq } from "drizzle-orm";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { paymentRecorded } from "../modules/payments";
import { handlePublicApi, type PublicApiResponse } from "../public-api/handler";
import { memoryRateLimiter, type RateLimiter } from "../public-api/rate-limit";
import { addMember, callerFor, sessionOf, type Member } from "../test-support";
import { createCaller } from "../root";
import { consumers } from "../wiring";
import { systemEnv } from "./action-env";
import { authenticateApiKey } from "./api-keys";
import { setEntitlements } from "./entitlement-store";
import { drainOutbox } from "./events";
import { isBlockedAddress, webhookUrlProblem } from "./ssrf";
import { decryptSecret, encryptSecret, signWebhook, verifyWebhookSignature } from "./webhook-crypto";
import { deliverDueWebhooks, webhookBackoffSeconds } from "./webhooks";

/* K-11, NF-24: API keys, the public API, signed webhooks. One private database, tenants a and b. */

let t: TestDatabase;
let owner: Member;
let ownerB: Member;
let accountant: Member;
let clerk: Member;
let server: Server;
let hookUrl: string;
const received: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
let hookStatus = 200;

beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, tenants.a.id, "owner");
  ownerB = await addMember(t, tenants.b.id, "owner");
  accountant = await addMember(t, tenants.a.id, "accountant");
  clerk = await addMember(t, tenants.a.id, "clerk");
  await setEntitlements(t.app, tenants.a.id, ["accounts", "payments"]);
  await setEntitlements(t.app, tenants.b.id, ["accounts", "payments"]);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.statusCode = hookStatus;
      res.end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  hookUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
});
afterAll(async () => {
  server?.close();
  await t?.stop();
});

const as = (m: Member) => callerFor(t, m);

describe("signatures (K-11)", () => {
  const body = '{"id":"evt_1","type":"payments.payment_recorded"}';
  const secret = "whsec_test";

  it("matches the published test vector", () => {
    // HMAC-SHA256 keyed with the secret over "<t>.<body>", hex (checked with Python's hmac module).
    expect(signWebhook(secret, body, 1_700_000_000)).toBe("t=1700000000,v1=2fc94f99b548c88597e8c30a022e3c0068b2391114fa546f5265b1f50c4c9fa0");
  });

  it("verifies, and refuses a tampered body, a wrong secret, a stale timestamp and garbage", () => {
    const header = signWebhook(secret, body, 1_700_000_000);
    const base = { secret, header, body, now: 1_700_000_100 };
    expect(verifyWebhookSignature(base)).toEqual({ ok: true });
    expect(verifyWebhookSignature({ ...base, body: body + " " })).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyWebhookSignature({ ...base, secret: "whsec_other" })).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyWebhookSignature({ ...base, now: 1_700_000_000 + 301 })).toEqual({ ok: false, reason: "stale" });
    expect(verifyWebhookSignature({ ...base, now: 1_700_000_000 + 301, toleranceSeconds: 600 })).toEqual({ ok: true });
    expect(verifyWebhookSignature({ ...base, header: "nonsense" })).toEqual({ ok: false, reason: "malformed" });
  });

  it("stores secrets encrypted and reads them back", () => {
    const stored = encryptSecret("whsec_abc");
    expect(stored).not.toContain("whsec_abc");
    expect(decryptSecret(stored)).toBe("whsec_abc");
    // Tamper with the first character of the ciphertext, always to a different one (replacing the last character with "A" changed nothing one time in 64 when it already was "A": the intermittent failure).
    const [version, iv, tag, body] = stored.split(".");
    const tampered = [version, iv, tag, `${body![0] === "A" ? "B" : "A"}${body!.slice(1)}`].join(".");
    expect(tampered).not.toBe(stored);
    expect(() => decryptSecret(tampered)).toThrow();
  });
});

describe("backoff and the SSRF guard", () => {
  it("doubles from the base and stops at the cap", () => {
    expect([1, 2, 3, 4, 5].map((n) => webhookBackoffSeconds(n, 30, 100))).toEqual([30, 60, 100, 100, 100]);
  });

  it("refuses private and loopback targets in production mode only", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700::1111"]) expect(isBlockedAddress(ip), ip).toBe(false);
    const prod = { allowPrivate: false };
    expect(webhookUrlProblem("http://example.com/x", prod)).toMatch(/https/);
    expect(webhookUrlProblem("https://localhost/x", prod)).not.toBeNull();
    expect(webhookUrlProblem("https://127.0.0.1/x", prod)).not.toBeNull();
    expect(webhookUrlProblem("https://[::1]/x", prod)).not.toBeNull();
    expect(webhookUrlProblem("https://169.254.169.254/latest", prod)).not.toBeNull();
    expect(webhookUrlProblem("https://user:pw@example.com/x", prod)).not.toBeNull();
    expect(webhookUrlProblem("https://example.com/hooks", prod)).toBeNull();
    expect(webhookUrlProblem("http://127.0.0.1:3000/x", { allowPrivate: true })).toBeNull();
  });
});

describe("API keys (K-11)", () => {
  it("are created by integrations:manage, show the token once and store only a hash", async () => {
    await expect(as(clerk).integrations.apiKeys.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    const { key, token } = await as(owner).integrations.apiKeys.create({ name: "ERP", permissions: ["accounts:read"] });
    expect(token).toMatch(/^flk_[0-9a-f]{16}_[0-9a-f]{64}$/);
    expect(key).not.toHaveProperty("secretHash");
    const [row] = await t.admin.select().from(apiKey).where(eq(apiKey.id, key.id));
    expect(JSON.stringify(row)).not.toContain(token.split("_")[2]);
    expect(row!.secretHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(await as(owner).integrations.apiKeys.list())).not.toContain(token.split("_")[2]);
    const [audit] = await t.admin.select().from(auditLog).where(eq(auditLog.action, "integrations.api_key_create")).orderBy(desc(auditLog.occurredAt)).limit(1);
    expect(JSON.stringify(audit, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))).not.toContain(token.split("_")[2]);
  });

  it("carry only permissions the creator holds, and never access, settings or integrations management", async () => {
    await as(owner).access.grant({ userId: accountant.userId, permission: "integrations:manage" });
    // The accountant has payments:read but not gis:edit or exceptions beyond their role.
    await expect(as(accountant).integrations.apiKeys.create({ name: "x", permissions: ["gis:edit"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(as(accountant).integrations.apiKeys.create({ name: "x", permissions: ["accounts:read", "tariffs:manage"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(as(owner).integrations.apiKeys.create({ name: "x", permissions: ["access:manage"] })).rejects.toThrow(/cannot manage/);
    await expect(as(owner).integrations.apiKeys.create({ name: "x", permissions: ["integrations:manage"] })).rejects.toThrow();
    await expect(as(owner).integrations.apiKeys.create({ name: "x", permissions: ["accounts:read"], expiresAt: new Date(Date.now() - 1000) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const ok = await as(accountant).integrations.apiKeys.create({ name: "acct", permissions: ["payments:read", "billing:read"] });
    expect(ok.key.permissions).toEqual(["payments:read", "billing:read"]);
    await as(owner).access.revoke({ userId: accountant.userId, permission: "integrations:manage" });
  });

  it("are refused the moment they are revoked or expire, with no caching", async () => {
    const { key, token } = await as(owner).integrations.apiKeys.create({ name: "temp", permissions: ["accounts:read"] });
    expect(await authenticateApiKey(t.app, token)).toMatchObject({ keyId: key.id, organizationId: tenants.a.id });
    await as(owner).integrations.apiKeys.revoke({ id: key.id });
    expect(await authenticateApiKey(t.app, token)).toBeNull();
    // Revoking again changes nothing and is not audited twice.
    const before = (await t.admin.select().from(auditLog).where(eq(auditLog.action, "integrations.api_key_revoke"))).length;
    await as(owner).integrations.apiKeys.revoke({ id: key.id });
    expect((await t.admin.select().from(auditLog).where(eq(auditLog.action, "integrations.api_key_revoke"))).length).toBe(before);

    const soon = await as(owner).integrations.apiKeys.create({ name: "soon", permissions: ["accounts:read"], expiresAt: new Date(Date.now() + 60_000) });
    expect(await authenticateApiKey(t.app, soon.token)).not.toBeNull();
    expect(await authenticateApiKey(t.app, soon.token, new Date(Date.now() + 61_000))).toBeNull();
    await t.admin.update(apiKey).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(apiKey.id, soon.key.id));
    expect(await authenticateApiKey(t.app, soon.token)).toBeNull();
  });

  it("are refused for a wrong secret, a malformed token and another organization's prefix", async () => {
    const { token } = await as(owner).integrations.apiKeys.create({ name: "x", permissions: ["accounts:read"] });
    const [, prefix] = token.split("_");
    expect(await authenticateApiKey(t.app, `flk_${prefix}_${"0".repeat(64)}`)).toBeNull();
    expect(await authenticateApiKey(t.app, "flk_nope")).toBeNull();
    expect(await authenticateApiKey(t.app, `flk_${"a".repeat(16)}_${"b".repeat(64)}`)).toBeNull();
    // A tenant B manager cannot revoke or see A's key.
    const [row] = await t.admin.select().from(apiKey).where(eq(apiKey.prefix, prefix!));
    await expect(as(ownerB).integrations.apiKeys.revoke({ id: row!.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await as(ownerB).integrations.apiKeys.list()).map((k) => k.id)).not.toContain(row!.id);
  });
});

describe("the public API (K-11)", () => {
  const limiter = memoryRateLimiter();
  const get = (token: string | null, path: string[], query = "", l: RateLimiter = limiter): Promise<PublicApiResponse> =>
    handlePublicApi({ method: "GET", path, query: new URLSearchParams(query), authorization: token ? `Bearer ${token}` : null }, { db: t.app, limiter: l });
  const parse = (r: PublicApiResponse) => JSON.parse(r.body) as { data?: unknown; next?: string | null; error?: { code: string } };
  let accountId: string;
  let accountNumber: string;

  beforeAll(async () => {
    const customer = await as(owner).accounts.customers.create({ type: "person", name: "Public API Customer", contacts: [] });
    const a = await as(owner).accounts.create({ customerId: customer.id });
    accountId = a.id;
    accountNumber = a.number;
  });

  it("serves accounts to a key with accounts:read, by id and by number, and refuses what the key lacks", async () => {
    const { token } = await as(owner).integrations.apiKeys.create({ name: "reader", permissions: ["accounts:read"] });
    const list = await get(token, ["accounts"]);
    expect(list.status).toBe(200);
    expect(list.headers["Cache-Control"]).toBe("no-store");
    expect((parse(list).data as { id: string }[]).map((x) => x.id)).toContain(accountId);
    const one = await get(token, ["accounts", accountId]);

    expect(one.body).toContain(accountId);
    expect(one.status).toBe(200);
    expect(parse(await get(token, ["accounts", accountNumber])).data).toMatchObject({ id: accountId });
    // No payments:read, no billing:read.
    expect((await get(token, ["payments"])).status).toBe(403);
    expect((await get(token, ["accounts", accountId, "balance"])).status).toBe(404); // Billing is not licensed here
    expect((await get(token, ["nothing"])).status).toBe(404);
    expect((await get(token, ["accounts", "not-a-thing"])).status).toBe(404);
    expect((await get(token, ["accounts"], "limit=0")).status).toBe(400);
  });

  it("answers 401 for a missing, malformed, wrong, revoked or expired key, and 405 for writes", async () => {
    const { key, token } = await as(owner).integrations.apiKeys.create({ name: "doomed", permissions: ["accounts:read"] });
    expect((await get(token, ["accounts"])).status).toBe(200);
    await as(owner).integrations.apiKeys.revoke({ id: key.id });
    const revoked = await get(token, ["accounts"]);
    expect(revoked.status).toBe(401);
    expect(parse(revoked).error?.code).toBe("invalid_api_key");
    expect((await get(null, ["accounts"])).status).toBe(401);
    expect((await get("flk_x", ["accounts"])).status).toBe(401);
    const post = await handlePublicApi({ method: "POST", path: ["accounts"], query: new URLSearchParams(), authorization: `Bearer ${token}` }, { db: t.app, limiter });
    expect(post.status).toBe(405);
    const live = await as(owner).integrations.apiKeys.create({ name: "live", permissions: ["accounts:read"] });
    expect((await handlePublicApi({ method: "POST", path: ["accounts"], query: new URLSearchParams(), authorization: `Bearer ${live.token}` }, { db: t.app, limiter })).status).toBe(405);
  });

  it("can never call a mutation, even in process", async () => {
    const { token } = await as(owner).integrations.apiKeys.create({ name: "ro", permissions: ["accounts:read", "accounts:create"] });
    const auth = (await authenticateApiKey(t.app, token))!;
    await expect(createCaller({ db: t.app, session: auth.session }).accounts.customers.create({ type: "person", name: "Nope", contacts: [] })).rejects.toThrow(/read-only/);
  });

  it("serves payments only while Payments is licensed, and only the key's organization", async () => {
    const { token } = await as(owner).integrations.apiKeys.create({ name: "pay", permissions: ["payments:read"] });
    const eventId = randomUUID();
    await t.admin.execute(
      (await import("drizzle-orm")).sql`insert into payments.payment_event (id, organization_id, channel, provider_reference, amount, currency, payload, occurred_at)
        values (${eventId}, ${tenants.a.id}, 'bank', ${`API-${eventId}`}, 500, 'KES', '{}'::jsonb, now()),
               (${randomUUID()}, ${tenants.b.id}, 'bank', ${`B-${eventId}`}, 700, 'KES', '{}'::jsonb, now())`,
    );
    await t.admin.execute((await import("drizzle-orm")).sql`insert into payments.payment_transition (organization_id, payment_event_id, step, from_state, to_state, source)
      select organization_id, id, 1, null, 'received', 'system' from payments.payment_event`);
    const res = parse(await get(token, ["payments"]));
    const refs = (res.data as { providerReference: string; amount: string }[]).map((p) => p.providerReference);
    expect(refs).toContain(`API-${eventId}`);
    expect(refs.some((r) => r.startsWith("B-"))).toBe(false);
    expect((res.data as { amount: string }[])[0]!.amount).toMatch(/^\d+$/); // bigint as a string
    const one = await get(token, ["payments", eventId]);
    expect(one.body.slice(0, 200)).toContain("payment");
    expect(one.status).toBe(200);

    await setEntitlements(t.app, tenants.a.id, ["accounts"]);
    expect((await get(token, ["payments"])).status).toBe(404);
    await setEntitlements(t.app, tenants.a.id, ["accounts", "payments"]);
  });

  it("limits each key per minute with 429 and Retry-After, and fails closed when the limiter is down", async () => {
    const { token } = await as(owner).integrations.apiKeys.create({ name: "slow", permissions: ["accounts:read"], rateLimitPerMinute: 3 });
    // A fixed instant: the limiter counts per wall-clock minute, so five calls straddling a minute boundary (a slow machine) once got a fresh window and failed intermittently.
    const memory = memoryRateLimiter();
    const own: RateLimiter = { hit: (key, limit) => memory.hit(key, limit, 1_700_000_010_000) };
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await get(token, ["accounts"], "", own)).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    const refused = await get(token, ["accounts"], "", own);
    expect(Number(refused.headers["Retry-After"])).toBeGreaterThanOrEqual(1);
    expect(Number(refused.headers["Retry-After"])).toBeLessThanOrEqual(60);
    expect(refused.headers["X-RateLimit-Remaining"]).toBe("0");
    // Another key has its own budget.
    const other = await as(owner).integrations.apiKeys.create({ name: "other", permissions: ["accounts:read"], rateLimitPerMinute: 3 });
    expect((await get(other.token, ["accounts"], "", own)).status).toBe(200);
    const down: RateLimiter = { hit: () => Promise.reject(new Error("redis down")) };
    const failed = await get(token, ["accounts"], "", down);
    expect(failed.status).toBe(503);
    expect(failed.headers["Retry-After"]).toBeDefined();
  });

  it("scopes a key to its creator's area restrictions", async () => {
    const limited = await addMember(t, tenants.a.id, "owner");
    const scheme = await as(owner).hierarchy.createArea({ level: "scheme", code: "KS1", name: "Key scheme" });
    await as(owner).access.setScope({ userId: limited.userId, areaIds: [scheme.id], routeIds: [] });
    const { token } = await as(limited).integrations.apiKeys.create({ name: "scoped", permissions: ["accounts:read"] });
    // The account made by someone else with no service point is outside this creator's scope.
    const ids = (parse(await get(token, ["accounts"])).data as { id: string }[]).map((a) => a.id);
    expect(ids).not.toContain(accountId);
    expect((await get(token, ["accounts", accountId])).status).toBe(404);
  });
});

describe("webhooks (K-11, NF-24)", () => {
  let endpointId: string;
  let secret: string;

  const publish = (providerReference = `REF-${randomUUID().slice(0, 8)}`, org: string = tenants.a.id) =>
    withTenant(t.app, org, (tx) =>
      systemEnv(tx, org).publish(paymentRecorded, {
        paymentEventId: randomUUID(),
        channel: "mpesa_c2b",
        providerReference,
        amount: "50000",
        currency: "KES",
        state: "received",
        occurredAt: new Date().toISOString(),
        duplicateOfEventId: null,
      }),
    );
  const makeDue = () => t.admin.update(webhookDelivery).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(webhookDelivery.status, "pending"));
  const deliveries = (id = endpointId) => t.admin.select().from(webhookDelivery).where(eq(webhookDelivery.endpointId, id)).orderBy(webhookDelivery.createdAt);
  const openFailures = () => t.admin.select().from(exception).where(and(eq(exception.type, "WEBHOOK_FAILURE"), eq(exception.organizationId, tenants.a.id)));

  beforeAll(async () => {
    const made = await as(owner).integrations.webhooks.create({ url: hookUrl, description: "ERP", eventTypes: ["payments.payment_recorded"] });
    endpointId = made.endpoint.id;
    secret = made.secret;
    await as(owner).config.set({
      key: "kernel.webhooks",
      value: { maxAttempts: 3, baseDelaySeconds: 30, maxDelaySeconds: 3600, pauseAfterFailedDeliveries: 2, timeoutSeconds: 5 },
      expectedVersion: 0,
      reason: "test",
    });
  });

  it("validates the URL and the events, never shows the secret again, and lists what can be subscribed to", async () => {
    expect(secret).toMatch(/^whsec_/);
    expect(JSON.stringify(await as(owner).integrations.webhooks.list())).not.toContain(secret);
    const [row] = await t.admin.select().from(webhookEndpoint).where(eq(webhookEndpoint.id, endpointId));
    expect(row!.secretCiphertext).not.toContain(secret);
    expect(decryptSecret(row!.secretCiphertext)).toBe(secret);
    await expect(as(owner).integrations.webhooks.create({ url: "not a url", eventTypes: ["payments.payment_recorded"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(as(owner).integrations.webhooks.create({ url: hookUrl, eventTypes: ["billing.invoice_issued"] })).rejects.toThrow(/Not available/);
    expect((await as(owner).integrations.webhooks.eventTypes()).map((e) => e.type).sort()).toEqual(["payments.payment_recorded", "payments.payment_state_changed"]);
    // Unlicensed Payments: nothing to subscribe to.
    await setEntitlements(t.app, tenants.b.id, ["accounts"]);
    expect(await as(ownerB).integrations.webhooks.eventTypes()).toEqual([]);
    await setEntitlements(t.app, tenants.b.id, ["accounts", "payments"]);
  });

  it("delivers a signed payment event from the outbox once, with a verifiable signature", async () => {
    received.length = 0;
    hookStatus = 200;
    await publish("REF-SIGNED");
    await drainOutbox(t.app, consumers);
    await drainOutbox(t.app, consumers); // a second drain adds nothing
    expect(await deliverDueWebhooks(t.app)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(received).toHaveLength(1);
    const r = received[0]!;
    expect(verifyWebhookSignature({ secret, header: String(r.headers["flowless-signature"]), body: r.body })).toEqual({ ok: true });
    expect(r.headers["flowless-event-type"]).toBe("payments.payment_recorded");
    const envelope = JSON.parse(r.body) as { id: string; type: string; organizationId: string; data: { providerReference: string; amount: string } };
    expect(envelope).toMatchObject({ type: "payments.payment_recorded", organizationId: tenants.a.id, data: { providerReference: "REF-SIGNED", amount: "50000" } });
    expect(r.headers["flowless-event-id"]).toBe(envelope.id);
    const [d] = (await deliveries()).slice(-1);
    expect(d).toMatchObject({ status: "delivered", attempts: 1, eventId: envelope.id });
    expect(await t.admin.select().from(webhookAttempt).where(eq(webhookAttempt.deliveryId, d!.id))).toHaveLength(1);
    // Nothing more is due.
    expect((await deliverDueWebhooks(t.app)).claimed).toBe(0);
  });

  it("sends only to endpoints subscribed to the event, in the event's organization", async () => {
    const other = await as(ownerB).integrations.webhooks.create({ url: hookUrl, eventTypes: ["payments.payment_recorded"] });
    const unsubscribed = await as(owner).integrations.webhooks.create({ url: hookUrl, eventTypes: ["payments.payment_state_changed"] });
    const before = (await deliveries()).length;
    await publish("REF-ROUTED");
    await drainOutbox(t.app, consumers);
    expect((await deliveries()).length).toBe(before + 1);
    expect(await deliveries(unsubscribed.endpoint.id)).toHaveLength(0);
    expect(await deliveries(other.endpoint.id)).toHaveLength(0);
    await deliverDueWebhooks(t.app);
    await publish("REF-B", tenants.b.id);
    await drainOutbox(t.app, consumers);
    expect(await deliveries(other.endpoint.id)).toHaveLength(1);
    expect((await deliveries()).length).toBe(before + 1);
    await deliverDueWebhooks(t.app);
  });

  it("retries with exponential backoff, then makes a persistent failure an exception and pauses the endpoint", async () => {
    received.length = 0;
    hookStatus = 500;
    await publish("REF-FAIL-1");
    await drainOutbox(t.app, consumers);
    const start = Date.now();
    expect(await deliverDueWebhooks(t.app)).toMatchObject({ retrying: 1 });
    let [d] = (await deliveries()).slice(-1);
    expect(d).toMatchObject({ status: "pending", attempts: 1, lastStatusCode: 500 });
    // First retry after about 30 s, the second after about 60 s.
    expect(d!.nextAttemptAt.getTime() - start).toBeGreaterThan(25_000);
    expect(d!.nextAttemptAt.getTime() - start).toBeLessThan(40_000);
    expect((await deliverDueWebhooks(t.app)).claimed).toBe(0); // not due yet
    await makeDue();
    const second = Date.now();
    await deliverDueWebhooks(t.app);
    [d] = (await deliveries()).slice(-1);
    expect(d).toMatchObject({ status: "pending", attempts: 2 });
    expect(d!.nextAttemptAt.getTime() - second).toBeGreaterThan(55_000);
    expect(d!.nextAttemptAt.getTime() - second).toBeLessThan(70_000);
    expect(await openFailures()).toHaveLength(0);

    await makeDue();
    expect(await deliverDueWebhooks(t.app)).toMatchObject({ failed: 1 });
    [d] = (await deliveries()).slice(-1);
    expect(d).toMatchObject({ status: "failed", attempts: 3 });
    const attempts = await t.admin.select().from(webhookAttempt).where(eq(webhookAttempt.deliveryId, d!.id)).orderBy(webhookAttempt.attemptNo);
    expect(attempts.map((a) => [a.attemptNo, a.outcome, a.statusCode])).toEqual([[1, "http_error", 500], [2, "http_error", 500], [3, "http_error", 500]]);
    // Each attempt was signed afresh.
    expect(new Set(received.map((r) => r.headers["flowless-attempt"]))).toEqual(new Set(["1", "2", "3"]));

    // A visible exception with an owner (NF-24); the endpoint stays active after one failed delivery.
    const open = await openFailures();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ status: "open", source: "kernel", subjectKind: "webhook", subjectRef: endpointId, ownerUserId: owner.userId });
    expect((await as(owner).integrations.webhooks.list()).find((e) => e.id === endpointId)!.status).toBe("active");

    // The second failed delivery in a row pauses it.
    await publish("REF-FAIL-2");
    await drainOutbox(t.app, consumers);
    for (let i = 0; i < 3; i++) {
      await makeDue();
      await deliverDueWebhooks(t.app);
    }
    const ep = (await as(owner).integrations.webhooks.list()).find((e) => e.id === endpointId)!;
    expect(ep).toMatchObject({ status: "paused" });
    expect(ep.pausedReason).toMatch(/Paused automatically/);
    const still = await openFailures();
    expect(still).toHaveLength(1);
    expect(still[0]!.occurrences).toBe(2);
    expect(still[0]!.detail).toMatch(/paused/);
    expect((await t.admin.select().from(auditLog).where(eq(auditLog.action, "integrations.webhook_pause"))).length).toBeGreaterThan(0);

    // A paused endpoint gets no new deliveries.
    const count = (await deliveries()).length;
    await publish("REF-WHILE-PAUSED");
    await drainOutbox(t.app, consumers);
    expect((await deliveries()).length).toBe(count);
  });

  it("recovers: resume, redeliver, and the exception resolves itself on success", async () => {
    received.length = 0;
    hookStatus = 200;
    await as(owner).integrations.webhooks.resume({ id: endpointId });
    const failed = (await deliveries()).filter((d) => d.status === "failed");
    const { deliveryId } = await as(owner).integrations.webhooks.deliveries.redeliver({ id: failed[0]!.id });
    await expect(as(owner).integrations.webhooks.deliveries.redeliver({ id: deliveryId })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await deliverDueWebhooks(t.app)).toMatchObject({ delivered: 1 });
    const detail = await as(owner).integrations.webhooks.deliveries.get({ id: deliveryId });
    expect(detail).toMatchObject({ status: "delivered", redeliveryOfId: failed[0]!.id });
    expect(detail.attempts).toHaveLength(1);
    expect(received).toHaveLength(1);
    expect((await openFailures()).filter((e) => e.status !== "resolved")).toHaveLength(0);
    // The original and its attempts are untouched.
    expect((await as(owner).integrations.webhooks.deliveries.get({ id: failed[0]!.id })).attempts).toHaveLength(3);
  });

  it("sends a test ping, and the attempt log cannot be changed", async () => {
    received.length = 0;
    const { deliveryId } = await as(owner).integrations.webhooks.test({ id: endpointId });
    await deliverDueWebhooks(t.app);
    expect(JSON.parse(received[0]!.body)).toMatchObject({ type: "webhook.test", id: null });
    const status = (await as(owner).integrations.webhooks.deliveries.list({ endpointId })).find((d) => d.id === deliveryId)!.status;
    expect(status).toBe("delivered");
    await expect(withTenant(t.app, tenants.a.id, (tx) => tx.update(webhookAttempt).set({ error: "edited" }))).rejects.toThrow();
    await expect(withTenant(t.app, tenants.a.id, (tx) => tx.delete(webhookAttempt))).rejects.toThrow();
  });

  it("rotates the secret at once and audits management changes without secrets", async () => {
    const { secret: fresh } = await as(owner).integrations.webhooks.rotateSecret({ id: endpointId });
    expect(fresh).not.toBe(secret);
    received.length = 0;
    await as(owner).integrations.webhooks.test({ id: endpointId });
    await deliverDueWebhooks(t.app);
    const r = received[0]!;
    expect(verifyWebhookSignature({ secret: fresh, header: String(r.headers["flowless-signature"]), body: r.body }).ok).toBe(true);
    expect(verifyWebhookSignature({ secret, header: String(r.headers["flowless-signature"]), body: r.body }).ok).toBe(false);
    const entries = await t.admin.select().from(auditLog).where(eq(auditLog.organizationId, tenants.a.id));
    expect(JSON.stringify(entries, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))).not.toContain(fresh);
    expect(JSON.stringify(entries, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))).not.toContain(secret);
    expect(entries.map((e) => e.action)).toEqual(expect.arrayContaining(["integrations.webhook_create", "integrations.webhook_rotate_secret", "integrations.webhook_test", "integrations.api_key_create"]));
  });

  it("blocks private targets at delivery in production mode, without retrying", async () => {
    await as(owner).integrations.webhooks.test({ id: endpointId });
    const result = await deliverDueWebhooks(t.app, { allowPrivate: false });
    expect(result).toMatchObject({ claimed: 1, failed: 1 });
    const [d] = (await deliveries()).slice(-1);
    expect(d).toMatchObject({ status: "failed", attempts: 1 });
    const [a] = await t.admin.select().from(webhookAttempt).where(eq(webhookAttempt.deliveryId, d!.id));
    expect(a!.outcome).toBe("blocked");
  });

  it("keeps tenant B out of A's endpoints and deliveries", async () => {
    const [d] = await deliveries();
    await expect(as(ownerB).integrations.webhooks.pause({ id: endpointId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(as(ownerB).integrations.webhooks.deliveries.get({ id: d!.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(as(ownerB).integrations.webhooks.deliveries.redeliver({ id: d!.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await as(ownerB).integrations.webhooks.deliveries.list({})).map((x) => x.endpointId)).not.toContain(endpointId);
    void sessionOf;
  });
});
