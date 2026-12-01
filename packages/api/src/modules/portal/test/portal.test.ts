import { withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import superjson from "superjson";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

process.env.COMMUNICATIONS_CREDENTIALS_KEY = randomBytes(32).toString("base64");

import { createTrpcHandler } from "../../../http";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { drainOutbox } from "../../../kernel/events";
import { runJobs } from "../../../kernel/jobs";
import { createCaller } from "../../../root";
import { addMember, callerFor, type Member } from "../../../test-support";
import { consumers, jobs } from "../../../wiring";
import { heldPeriods, portalAccounts } from "../../accounts";
import { fakeSms } from "../../communications";

let t: TestDatabase;
let owner: Member;
let clerk: Member;
let cashier: Member;
let ownerB: Member;
const A = tenants.a.id;
const B = tenants.b.id;
const CODE = tenants.a.slug;
const LICENSED = ["accounts", "communications", "portal"] as const;

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const rows = (query: ReturnType<typeof sql>) => t.admin.execute<Row>(query);
const staff = () => callerFor(t, owner);
const portalAs = (token: string | null = null, ip: string | null = null) => createCaller({ db: t.app, session: null, customerToken: token, clientIp: ip });

let ipN = 0;
const freshIp = () => `10.0.${Math.floor(++ipN / 250)}.${ipN % 250}`;

async function pipeline() {
  for (let i = 0; i < 3; i += 1) {
    await drainOutbox(t.app, consumers);
    await runJobs(t.app, jobs, { batch: 50 });
  }
}

async function customer(name: string, phone: string | null, orgCaller = staff()) {
  const c = await orgCaller.accounts.customers.create({ type: "person", name, contacts: phone ? [{ channel: "phone", value: phone, isPrimary: true }] : [] });
  const a = await orgCaller.accounts.create({ customerId: c.id });
  return { customerId: c.id, accountId: a.id, number: a.number };
}

let phoneSeq = 0;
/** A customer with a phone of their own, so a test never depends on another test's rate limits or state. */
async function fresh(name: string) {
  const typed = `0740${String(100_000 + ++phoneSeq)}`;
  const c = await customer(name, typed);
  return { ...c, typed, msisdn: `254${typed.slice(1)}` };
}

/** The most recent code Communications handed the fake provider for `msisdn`. */
function lastCode(msisdn: string): string | undefined {
  const sent = [...fakeSms.sent].reverse().find((s) => s.to === msisdn || s.to === `+${msisdn}`);
  return sent?.body.match(/\b(\d{6})\b/)?.[1];
}
async function sendOtp(phone: string, ip = freshIp()) {
  const r = await portalAs(null, ip).portal.public.otpRequest({ orgCode: CODE, phone });
  await pipeline();
  return r;
}
async function signIn(phone: string, msisdn: string, ip = freshIp()) {
  const r = await sendOtp(phone, ip);
  const code = lastCode(msisdn);
  expect(code).toBeDefined();
  const v = await portalAs(null, ip).portal.public.otpVerify({ orgCode: CODE, challengeId: r.challengeId, code: code! });
  if (!v.ok) throw new Error("sign-in failed");
  return v.token;
}
async function freshToken(name: string) {
  const p = await fresh(name);
  return signIn(p.typed, p.msisdn);
}
async function setSecurity(patch: Record<string, unknown>) {
  const c = staff();
  const history = await c.config.history({ key: "portal.security" });
  const current = (await c.config.list()).find((s: { key: string }) => s.key === "portal.security") as { value: Record<string, unknown> } | undefined;
  await c.config.set({ key: "portal.security", value: { ...(current?.value ?? {}), ...patch }, expectedVersion: history.length });
}
const code = async (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code ?? "ERROR");

// Phones (typed as people type them) and their 254 forms.
const ALICE = { typed: "0711 111 111", msisdn: "254711111111" };
const BOB = { typed: "0722222222", msisdn: "254722222222" };
const CAROL_NEW = { typed: "0733333333", msisdn: "254733333333" };
let alice: Awaited<ReturnType<typeof customer>>;
let aliceBiz: Awaited<ReturnType<typeof customer>>;
let bob: Awaited<ReturnType<typeof customer>>;
let carol: Awaited<ReturnType<typeof customer>>;

let bobB: Awaited<ReturnType<typeof customer>>;

beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, A, "owner");
  clerk = await addMember(t, A, "clerk");
  cashier = await addMember(t, A, "cashier");
  ownerB = await addMember(t, B, "owner");
  await setEntitlements(t.app, A, [...LICENSED]);
  await setEntitlements(t.app, B, [...LICENSED]);
  const c = staff();
  await c.communications.providers.set({ provider: "fake", credentials: { unitCost: 80, currency: "KES" }, expectedVersion: 0, reason: "test" });
  await c.communications.templates.seedDefaults();
  await t.admin.execute(sql`insert into communications.wallet_ledger (organization_id, kind, amount, currency, note) values (${A}, 'top_up', 1000000, 'KES', 'test')`);
  alice = await customer("Alice Wanjiru", ALICE.typed);
  aliceBiz = await customer("Alice Water Kiosk", ALICE.msisdn.replace("254", "0")); // same phone, second customer
  bob = await customer("Bob Otieno", BOB.typed);
  carol = await customer("Carol Njeri", null);
  const gc = await staff().accounts.customers.create({ type: "person", name: "Placeholder Person", contacts: [{ channel: "phone", value: "0777777777" }] });
  await staff().accounts.create({ customerId: gc.id });
  // Tenant B has a customer with Alice's phone: it must never be reachable from A's portal.
  bobB = await customer("Bob in B", ALICE.typed, callerFor(t, ownerB));
  await setSecurity({ limits: { otpPerPhone: 100, otpPerAddress: 30, otpPerOrganization: 500, failuresPerAddress: 20, failuresPerPhone: 15 } });
});
afterAll(() => t?.stop());
beforeEach(async () => {
  fakeSms.reset();
  await setEntitlements(t.app, A, [...LICENSED]);
});

describe("organization lookup and branding", () => {
  // NF-33: the portal shows its customers moments on the organization's clock, so it must be told the zone.
  it("tells the portal each organization's own time zone", async () => {
    const ownB = callerFor(t, ownerB);
    const regional = (await ownB.config.list()).find((s) => s.key === "kernel.regional")!;
    await ownB.config.set({ key: "kernel.regional", value: { ...(regional.value as object), timeZone: "Pacific/Auckland" }, expectedVersion: regional.latestVersion });

    await expect(portalAs().portal.public.branding({ orgCode: tenants.b.slug })).resolves.toMatchObject({ timeZone: "Pacific/Auckland" });
    await expect(portalAs().portal.public.branding({ orgCode: CODE })).resolves.toMatchObject({ timeZone: "Africa/Nairobi" });
  });

  it("says whether customers may have PDFs: off until the organization's setting turns it on", async () => {
    await expect(portalAs().portal.public.branding({ orgCode: CODE })).resolves.toMatchObject({ portalPdf: false });
    const doc = (await staff().config.list()).find((s) => s.key === "kernel.documents")!;
    await staff().config.set({ key: "kernel.documents", value: { staffPdf: false, portalPdf: true }, expectedVersion: doc.latestVersion });
    await expect(portalAs().portal.public.branding({ orgCode: CODE })).resolves.toMatchObject({ portalPdf: true });
    await expect(staff().organization.settings()).resolves.toMatchObject({ staffPdf: false });
    await staff().config.set({ key: "kernel.documents", value: { staffPdf: true, portalPdf: false }, expectedVersion: doc.latestVersion + 1 });
    await expect(portalAs().portal.public.branding({ orgCode: CODE })).resolves.toMatchObject({ portalPdf: false });
  });

  it("answers an unknown code and an unlicensed portal alike, and shows only branding", async () => {
    await expect(code(portalAs().portal.public.branding({ orgCode: "nosuchorg" }))).resolves.toBe("NOT_FOUND");
    const known = await portalAs().portal.public.branding({ orgCode: CODE });
    expect(known).toMatchObject({ displayName: tenants.a.name, smsSignIn: true, logoUrl: null });
    expect(Object.keys(known).sort()).toEqual(["accentColor", "displayName", "logoUrl", "portalPdf", "primaryColor", "smsSignIn", "supportEmail", "supportPhone", "termsText", "timeZone"]);
    await setEntitlements(t.app, A, ["accounts", "communications"]);
    await expect(code(portalAs().portal.public.branding({ orgCode: CODE }))).resolves.toBe("NOT_FOUND");
    await expect(code(portalAs().portal.public.branding({ orgCode: "NoSuchOrg" }))).resolves.toBe("NOT_FOUND");
  });

  it("is set by staff with portal:manage and is audited", async () => {
    const input = { displayName: "Maji Safi", logoUrl: "https://example.test/logo.png", primaryColor: "#0a6ebd", accentColor: null, supportPhone: "0700123456", supportEmail: "help@majisafi.test", termsText: "Pay by the 5th." };
    await expect(code(callerFor(t, cashier).portal.branding.set(input))).resolves.toBe("FORBIDDEN");
    await expect(code(staff().portal.branding.set({ ...input, logoUrl: "http://insecure.test/x.png" }))).resolves.toBe("BAD_REQUEST");
    await callerFor(t, clerk).portal.branding.set(input);
    await expect(portalAs().portal.public.branding({ orgCode: CODE })).resolves.toMatchObject({ displayName: "Maji Safi", primaryColor: "#0a6ebd", supportEmail: "help@majisafi.test" });
    const [audit] = await rows(sql`select before, after from kernel.audit_log where organization_id = ${A} and action = 'portal.branding_set' order by chain_index desc limit 1`);
    expect(audit!.after.displayName).toBe("Maji Safi");
    await staff().portal.branding.set({ ...input, displayName: "Maji Safi Ltd" });
    const [again] = await rows(sql`select before from kernel.audit_log where organization_id = ${A} and action = 'portal.branding_set' order by chain_index desc limit 1`);
    expect(again!.before.displayName).toBe("Maji Safi");
  });
});

describe("one-time code sign-in", () => {
  it("sends a code, verifies it once, links every customer holding the phone and nothing else", async () => {
    const r = await sendOtp(ALICE.typed);
    expect(fakeSms.sent).toHaveLength(1);
    expect(fakeSms.sent[0]!.body).toContain("water portal code");
    const otp = lastCode(ALICE.msisdn)!;
    const ip = freshIp();
    const wrong = await portalAs(null, ip).portal.public.otpVerify({ orgCode: CODE, challengeId: r.challengeId, code: otp === "000000" ? "111111" : "000000" });
    expect(wrong).toEqual({ ok: false });
    const ok = await portalAs(null, ip).portal.public.otpVerify({ orgCode: CODE, challengeId: r.challengeId, code: otp });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.token).toMatch(/^pls_[0-9a-f]{32}_[0-9a-f]{64}$/);

    const me = await portalAs(ok.token).portal.me();
    expect(me.customers.map((c) => c.id).sort()).toEqual([alice.customerId, aliceBiz.customerId].sort());
    expect(me.accounts.map((a) => a.accountId).sort()).toEqual([alice.accountId, aliceBiz.accountId].sort());
    expect(me.identity.phone).toBe("254••••••111");
    expect(JSON.stringify(me)).not.toContain(bob.number);
    expect(JSON.stringify(me)).not.toContain(bobB.accountId);

    // Replay: the same code does nothing the second time.
    await expect(portalAs(null, ip).portal.public.otpVerify({ orgCode: CODE, challengeId: r.challengeId, code: otp })).resolves.toEqual({ ok: false });
  });

  it("signs in over HTTP, through the handler the web app mounts, with no staff session", async () => {
    const handler = createTrpcHandler({ endpoint: "/api/trpc", getDb: () => t.app, getSession: async () => null });
    const ip = freshIp();
    const post = async (path: string, input: unknown) => {
      const response = await handler(
        new Request(`http://localhost:3000/api/trpc/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": ip },
          body: JSON.stringify(superjson.serialize(input)),
        }),
      );
      expect(response.status).toBe(200);
      return superjson.deserialize(((await response.json()) as { result: { data: Parameters<typeof superjson.deserialize>[0] } }).result.data);
    };
    const phone = await fresh("Http Customer");
    const { challengeId } = (await post("portal.public.otpRequest", { orgCode: CODE, phone: phone.typed })) as { challengeId: string };
    await pipeline();
    await expect(post("portal.public.otpVerify", { orgCode: CODE, challengeId, code: lastCode(phone.msisdn) })).resolves.toMatchObject({ ok: true });
  });

  it("answers the same for an unknown phone, sends nothing, and never verifies", async () => {
    const known = await sendOtp(BOB.typed);
    const unknown = await sendOtp("0744444444");
    expect(Object.keys(unknown).sort()).toEqual(Object.keys(known).sort());
    expect(unknown.resendAfterSeconds).toBe(known.resendAfterSeconds);
    expect(fakeSms.sent.map((s) => s.to)).toEqual([BOB.msisdn]);
    for (const guess of ["123456", "000000", "654321"]) {
      await expect(portalAs(null, freshIp()).portal.public.otpVerify({ orgCode: CODE, challengeId: unknown.challengeId, code: guess })).resolves.toEqual({ ok: false });
    }
    await expect(portalAs(null, freshIp()).portal.public.otpVerify({ orgCode: CODE, challengeId: randomUUID(), code: "123456" })).resolves.toEqual({ ok: false });
  });

  it("never sends to, or matches, a placeholder or a customer with no phone", async () => {
    await expect(code(portalAs(null, freshIp()).portal.public.otpRequest({ orgCode: CODE, phone: "0777777777" }))).resolves.toBe("BAD_REQUEST");
    await expect(code(portalAs(null, freshIp()).portal.public.otpRequest({ orgCode: CODE, phone: "" as string }))).resolves.toBe("BAD_REQUEST");
    await expect(code(portalAs(null, freshIp()).portal.public.otpRequest({ orgCode: CODE, phone: "254799999999" }))).resolves.toBe("OK");
    await pipeline();
    expect(fakeSms.sent).toHaveLength(0);
    const [stored] = await rows(sql`select count(*)::int as n from accounts.customer_contact where organization_id = ${A} and is_placeholder`);
    expect(stored!.n).toBeGreaterThan(0);
  });

  it("locks a code after too many wrong guesses, and expires it", async () => {
    const ip = freshIp();
    const lk = await fresh("Lock Test");
    const r = await sendOtp(lk.typed, ip);
    const otp = lastCode(lk.msisdn)!;
    const bad = otp === "123456" ? "654321" : "123456";
    for (let i = 0; i < 5; i += 1) await expect(portalAs(null, ip).portal.public.otpVerify({ orgCode: CODE, challengeId: r.challengeId, code: bad })).resolves.toEqual({ ok: false });
    await expect(portalAs(null, ip).portal.public.otpVerify({ orgCode: CODE, challengeId: r.challengeId, code: otp })).resolves.toEqual({ ok: false });
    const [row] = await rows(sql`select status, attempts from portal.otp_challenge where id = ${r.challengeId}`);
    expect(row).toMatchObject({ status: "locked", attempts: 5 });

    fakeSms.reset();
    const r2 = await sendOtp(lk.typed, ip);
    expect(r2.challengeId).not.toBe(r.challengeId);
    await t.admin.execute(sql`update portal.otp_challenge set expires_at = now() - interval '1 second' where id = ${r2.challengeId}`);
    await expect(portalAs(null, ip).portal.public.otpVerify({ orgCode: CODE, challengeId: r2.challengeId, code: lastCode(lk.msisdn)! })).resolves.toEqual({ ok: false });
  });

  it("keeps one pending code per phone and does not resend inside the cooldown", async () => {
    const phone = "0755555501";
    const first = await sendOtp(phone);
    const again = await sendOtp(phone);
    expect(again.challengeId).toBe(first.challengeId);
    await t.admin.execute(sql`update portal.otp_challenge set created_at = created_at - interval '2 minutes' where id = ${first.challengeId}`);
    const later = await sendOtp(phone);
    expect(later.challengeId).not.toBe(first.challengeId);
    const [pending] = await rows(sql`select count(*)::int as n from portal.otp_challenge where phone = '254755555501' and status = 'pending'`);
    expect(pending!.n).toBe(1);
    // The superseded code no longer works.
    await expect(portalAs(null, freshIp()).portal.public.otpVerify({ orgCode: CODE, challengeId: first.challengeId, code: "123456" })).resolves.toEqual({ ok: false });
  });

  it("limits requests per phone, per address and per organization, alike for known and unknown phones", async () => {
    await setSecurity({ limits: { otpPerPhone: 5, otpPerAddress: 30, otpPerOrganization: 500, failuresPerAddress: 20, failuresPerPhone: 15 } });
    const ip = freshIp();
    await t.admin.execute(sql`update portal.otp_challenge set created_at = created_at - interval '5 minutes' where status = 'pending'`);
    for (let i = 0; i < 5; i += 1) {
      await portalAs(null, freshIp()).portal.public.otpRequest({ orgCode: CODE, phone: "0766123456" });
      await t.admin.execute(sql`update portal.otp_challenge set created_at = created_at - interval '5 minutes' where status = 'pending'`);
    }
    await expect(code(portalAs(null, freshIp()).portal.public.otpRequest({ orgCode: CODE, phone: "0766123456" }))).resolves.toBe("TOO_MANY_REQUESTS");
    await expect(code(portalAs(null, freshIp()).portal.public.otpRequest({ orgCode: CODE, phone: BOB.typed }))).resolves.toBe("OK");
    await setSecurity({ limits: { otpPerPhone: 5, otpPerAddress: 2, otpPerOrganization: 500, failuresPerAddress: 20, failuresPerPhone: 15 } });
    await portalAs(null, ip).portal.public.otpRequest({ orgCode: CODE, phone: "0771000001" });
    await portalAs(null, ip).portal.public.otpRequest({ orgCode: CODE, phone: "0771000002" });
    await expect(code(portalAs(null, ip).portal.public.otpRequest({ orgCode: CODE, phone: "0771000003" }))).resolves.toBe("TOO_MANY_REQUESTS");
    await setSecurity({ limits: { otpPerPhone: 100, otpPerAddress: 30, otpPerOrganization: 500, failuresPerAddress: 20, failuresPerPhone: 15 } });
  });

  it("blocks guessing across codes from one address", async () => {
    await setSecurity({ limits: { otpPerPhone: 50, otpPerAddress: 50, otpPerOrganization: 500, failuresPerAddress: 4, failuresPerPhone: 15 } });
    const ip = freshIp();
    const r = await sendOtp(ALICE.typed, ip);
    for (let i = 0; i < 4; i += 1) await portalAs(null, ip).portal.public.otpVerify({ orgCode: CODE, challengeId: r.challengeId, code: "999999" });
    await expect(code(portalAs(null, ip).portal.public.otpVerify({ orgCode: CODE, challengeId: r.challengeId, code: "999999" }))).resolves.toBe("TOO_MANY_REQUESTS");
    await setSecurity({ limits: { otpPerPhone: 100, otpPerAddress: 30, otpPerOrganization: 500, failuresPerAddress: 20, failuresPerPhone: 15 } });
  });

  it("is unavailable without Communications (a clear refusal, the same for every phone)", async () => {
    await setEntitlements(t.app, A, ["accounts", "portal"]);
    await expect(portalAs().portal.public.branding({ orgCode: CODE })).resolves.toMatchObject({ smsSignIn: false });
    await expect(code(portalAs(null, freshIp()).portal.public.otpRequest({ orgCode: CODE, phone: ALICE.typed }))).resolves.toBe("PRECONDITION_FAILED");
    await expect(code(portalAs(null, freshIp()).portal.public.otpRequest({ orgCode: CODE, phone: "0788123456" }))).resolves.toBe("PRECONDITION_FAILED");
  });
});

describe("sessions and separation of staff and customers", () => {
  it("rejects missing, forged, cross-tenant and revoked tokens", async () => {
    const token = await freshToken("Session Test");
    await expect(code(portalAs(null).portal.me())).resolves.toBe("UNAUTHORIZED");
    await expect(code(portalAs("pls_bad").portal.me())).resolves.toBe("UNAUTHORIZED");
    const forged = `pls_${A.replace(/-/g, "")}_${"ab".repeat(32)}`;
    await expect(code(portalAs(forged).portal.me())).resolves.toBe("UNAUTHORIZED");
    // The same secret under tenant B's organization id is not a session there.
    const secret = token.split("_")[2]!;
    await expect(code(portalAs(`pls_${B.replace(/-/g, "")}_${secret}`).portal.me())).resolves.toBe("UNAUTHORIZED");
    const [row] = await rows(sql`select token_hash from portal.portal_session where organization_id = ${A} order by created_at desc limit 1`);
    expect(row!.token_hash).not.toContain(secret);

    await portalAs(token).portal.signOut();
    await expect(code(portalAs(token).portal.me())).resolves.toBe("UNAUTHORIZED");
  });

  it("gives a customer no staff session, and a staff session no customer powers", async () => {
    const token = await freshToken("Session Test");
    const asCustomer = portalAs(token);
    // A portal token is not a staff session: every staff procedure refuses it.
    await expect(code(asCustomer.accounts.customers.list())).resolves.toBe("UNAUTHORIZED");
    await expect(code(asCustomer.access.me())).resolves.toBe("UNAUTHORIZED");
    await expect(code(asCustomer.portal.claims.issue({ customerId: carol.customerId, reason: "no_phone" }))).resolves.toBe("UNAUTHORIZED");
    await expect(code(asCustomer.portal.branding.set({ displayName: "X", logoUrl: null, primaryColor: null, accentColor: null, supportPhone: null, supportEmail: null, termsText: null }))).resolves.toBe("UNAUTHORIZED");
    // A staff session is not a customer.
    await expect(code(staff().portal.me())).resolves.toBe("UNAUTHORIZED");
    await expect(code(staff().portal.signOut())).resolves.toBe("UNAUTHORIZED");
    // And customers never appear as members.
    const [m] = await rows(sql`select count(*)::int as n from auth.member where phone is not null`).catch(() => [{ n: 0 }]);
    expect(m!.n).toBe(0);
    const [u] = await rows(sql`select count(*)::int as n from auth."user" where email like '%254722222222%'`);
    expect(u!.n).toBe(0);
  });

  it("stops working at once when staff disable the identity, and works again when enabled", async () => {
    const p = await fresh("Dave Kamau");
    const token = await signIn(p.typed, p.msisdn);
    const [identity] = await rows(sql`select id from portal.customer_identity where organization_id = ${A} and phone = ${p.msisdn}`);
    await expect(portalAs(token).portal.me()).resolves.toBeTruthy();
    await expect(code(callerFor(t, cashier).portal.identities.setStatus({ identityId: identity!.id, status: "disabled", reason: "lost phone" }))).resolves.toBe("FORBIDDEN");
    await staff().portal.identities.setStatus({ identityId: identity!.id, status: "disabled", reason: "SIM swapped, owner asked" });
    await expect(code(portalAs(token).portal.me())).resolves.toBe("UNAUTHORIZED");
    // A disabled identity cannot sign in again either.
    fakeSms.reset();
    const r = await sendOtp(p.typed);
    expect(fakeSms.sent.filter((s) => s.to === p.msisdn)).toHaveLength(0);
    await expect(portalAs(null, freshIp()).portal.public.otpVerify({ orgCode: CODE, challengeId: r.challengeId, code: "123456" })).resolves.toEqual({ ok: false });
    await staff().portal.identities.setStatus({ identityId: identity!.id, status: "active", reason: "verified in person" });
    await t.admin.execute(sql`update portal.otp_challenge set created_at = created_at - interval '5 minutes' where status = 'pending'`);
    await expect(signIn(p.typed, p.msisdn)).resolves.toMatch(/^pls_/);
  });

  it("makes a staff unlink stick even after the phone still matches", async () => {
    const one = await fresh("Unlink One");
    const two = await customer("Unlink Two", one.typed);
    const token = await signIn(one.typed, one.msisdn);
    const [identity] = await rows(sql`select id from portal.customer_identity where organization_id = ${A} and phone = ${one.msisdn}`);
    const listed = await staff().portal.identities.list({ customerId: two.customerId });
    expect(listed).toHaveLength(1);
    await staff().portal.identities.unlink({ identityId: identity!.id, customerId: two.customerId, reason: "Kiosk sold to someone else" });
    const me = await portalAs(token).portal.me();
    expect(me.customers.map((c) => c.id)).toEqual([one.customerId]);
    await t.admin.execute(sql`update portal.otp_challenge set created_at = created_at - interval '5 minutes' where status = 'pending'`);
    const again = await signIn(one.typed, one.msisdn);
    expect((await portalAs(again).portal.me()).customers.map((c) => c.id)).toEqual([one.customerId]);
  });

  it("drops a phone-match customer when the customer's number changes", async () => {
    const swap = await customer("Swap Customer", "0712121212");
    const token = await signIn("0712121212", "254712121212");
    expect((await portalAs(token).portal.me()).customers.map((c) => c.id)).toEqual([swap.customerId]);
    const contacts = await staff().accounts.customers.get({ id: swap.customerId });
    const contactId = (contacts as { contacts: { id: string }[] }).contacts[0]!.id;
    await staff().accounts.contacts.update({ id: contactId, patch: { value: "0712121299" } });
    expect((await portalAs(token).portal.me()).customers).toEqual([]);
  });
});

describe("claim codes", () => {
  it("is issued by staff only, for customers who need one, and shown once", async () => {
    await expect(code(callerFor(t, cashier).portal.claims.issue({ customerId: carol.customerId, reason: "no_phone" }))).resolves.toBe("FORBIDDEN");
    await expect(code(staff().portal.claims.issue({ customerId: alice.customerId, reason: "no_phone" }))).resolves.toBe("BAD_REQUEST");
    await expect(code(staff().portal.claims.issue({ customerId: bobB.customerId, reason: "no_phone" }))).resolves.toBe("NOT_FOUND");
    const issued = await callerFor(t, clerk).portal.claims.issue({ customerId: carol.customerId, reason: "no_phone" });
    expect(issued.code).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
    const [stored] = await rows(sql`select code_hash from portal.claim_code where id = ${issued.id}`);
    expect(stored!.code_hash).not.toContain(issued.code.replace("-", ""));
    expect(JSON.stringify(await staff().portal.claims.list({ customerId: carol.customerId }))).not.toContain(issued.code.replace("-", ""));
    const [audit] = await rows(sql`select after from kernel.audit_log where organization_id = ${A} and action = 'portal.claim_issue' order by chain_index desc limit 1`);
    expect(JSON.stringify(audit)).not.toContain(issued.code.replace("-", ""));
    // A second code replaces the first.
    const second = await staff().portal.claims.issue({ customerId: carol.customerId, reason: "no_phone" });
    const list = await staff().portal.claims.list({ customerId: carol.customerId });
    expect(list.map((c) => c.status)).toEqual(["active", "revoked"]);
    expect(second.id).not.toBe(issued.id);
  });

  it("binds a new phone to the customer after a one-time code to that phone, once", async () => {
    const issued = await staff().portal.claims.issue({ customerId: carol.customerId, reason: "no_phone" });
    const ip = freshIp();
    const wrong = await portalAs(null, ip).portal.public.claimStart({ orgCode: CODE, code: "ZZZZZ-ZZZZZ", phone: CAROL_NEW.typed });
    expect(wrong).toEqual({ status: "invalid" });
    const started = await portalAs(null, ip).portal.public.claimStart({ orgCode: CODE, code: issued.code.toLowerCase(), phone: CAROL_NEW.typed });
    expect(started.status).toBe("otp_sent");
    if (started.status !== "otp_sent") return;
    await pipeline();
    const otp = lastCode(CAROL_NEW.msisdn)!;
    const done = await portalAs(null, ip).portal.public.otpVerify({ orgCode: CODE, challengeId: started.challengeId, code: otp });
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    const me = await portalAs(done.token).portal.me();
    expect(me.customers.map((c) => c.id)).toEqual([carol.customerId]);
    expect(me.accounts.map((a) => a.accountId)).toEqual([carol.accountId]);

    // Single use.
    await expect(portalAs(null, ip).portal.public.claimStart({ orgCode: CODE, code: issued.code, phone: "0733333399" })).resolves.toEqual({ status: "invalid" });
    const [claim] = await rows(sql`select redeemed_at, redeemed_by_identity_id from portal.claim_code where id = ${issued.id}`);
    expect(claim!.redeemed_at).not.toBeNull();
    const [audit] = await rows(sql`select after from kernel.audit_log where organization_id = ${A} and action = 'portal.claim_redeemed' order by chain_index desc limit 1`);
    expect(audit!.after).toMatchObject({ customerId: carol.customerId, mode: "otp" });
    // The database refuses to redeem or change a used code.
    await expect(withTenant(t.app, A, (tx) => tx.execute(sql`update portal.claim_code set revoked_at = now() where id = ${issued.id}`))).rejects.toThrow();
  });

  it("binds with the code alone when Communications is not licensed or the organization allows it", async () => {
    const issued = await staff().portal.claims.issue({ customerId: carol.customerId, reason: "no_phone" });
    await setEntitlements(t.app, A, ["accounts", "portal"]);
    const r = await portalAs(null, freshIp()).portal.public.claimStart({ orgCode: CODE, code: issued.code, phone: "0733333344" });
    expect(r.status).toBe("signed_in");
    if (r.status !== "signed_in") return;
    expect((await portalAs(r.token).portal.me()).customers.map((c) => c.id)).toContain(carol.customerId);
    const [audit] = await rows(sql`select after from kernel.audit_log where organization_id = ${A} and action = 'portal.claim_redeemed' order by chain_index desc limit 1`);
    expect(audit!.after).toMatchObject({ mode: "code_only" });

    await setEntitlements(t.app, A, [...LICENSED]);
    await setSecurity({ claim: { ttlHours: 72, requireOtp: false } });
    const next = await staff().portal.claims.issue({ customerId: carol.customerId, reason: "phone_unreachable" });
    const direct = await portalAs(null, freshIp()).portal.public.claimStart({ orgCode: CODE, code: next.code, phone: "0733333355" });
    expect(direct.status).toBe("signed_in");
    await setSecurity({ claim: { ttlHours: 72, requireOtp: true } });
  });

  it("refuses expired, revoked and guessed codes and rate limits the guessing", async () => {
    const issued = await staff().portal.claims.issue({ customerId: carol.customerId, reason: "no_phone", ttlHours: 1 });
    await t.admin.execute(sql`update portal.claim_code set expires_at = now() - interval '1 minute', created_at = created_at - interval '2 hours' where id = ${issued.id}`);
    expect((await staff().portal.claims.list({ customerId: carol.customerId })).find((c) => c.id === issued.id)).toMatchObject({ status: "expired" });
    await expect(portalAs(null, freshIp()).portal.public.claimStart({ orgCode: CODE, code: issued.code, phone: "0733333366" })).resolves.toEqual({ status: "invalid" });

    const live = await staff().portal.claims.issue({ customerId: carol.customerId, reason: "no_phone" });
    await staff().portal.claims.revoke({ claimId: live.id });
    await expect(portalAs(null, freshIp()).portal.public.claimStart({ orgCode: CODE, code: live.code, phone: "0733333366" })).resolves.toEqual({ status: "invalid" });
    await expect(code(staff().portal.claims.revoke({ claimId: live.id }))).resolves.toBe("PRECONDITION_FAILED");

    await setSecurity({ limits: { otpPerPhone: 100, otpPerAddress: 30, otpPerOrganization: 500, failuresPerAddress: 3, failuresPerPhone: 15 } });
    const ip = freshIp();
    for (let i = 0; i < 3; i += 1) await portalAs(null, ip).portal.public.claimStart({ orgCode: CODE, code: `AAAAA-AAAA${i}`, phone: "0733333377" });
    await expect(code(portalAs(null, ip).portal.public.claimStart({ orgCode: CODE, code: "AAAAA-AAAA9", phone: "0733333377" }))).resolves.toBe("TOO_MANY_REQUESTS");
    await setSecurity({ limits: { otpPerPhone: 100, otpPerAddress: 30, otpPerOrganization: 500, failuresPerAddress: 20, failuresPerPhone: 15 } });
  });

  it("lets one phone speak for several customers", async () => {
    const issued = await staff().portal.claims.issue({ customerId: carol.customerId, reason: "no_phone" });
    await setEntitlements(t.app, A, ["accounts", "portal"]);
    const other = await fresh("Gina Wairimu");
    const r = await portalAs(null, freshIp()).portal.public.claimStart({ orgCode: CODE, code: issued.code, phone: other.typed });
    expect(r.status).toBe("signed_in");
    if (r.status !== "signed_in") return;
    const me = await portalAs(r.token).portal.me();
    // The phone matched its own customer; the claim added Carol; nobody else came with it.
    expect(me.customers.map((c) => c.id).sort()).toEqual([other.customerId, carol.customerId].sort());
  });
});

describe("customer-scoped reads", () => {
  it("shows a former holder only their own period after a change of name", async () => {
    const holder = await customer("First Holder", "0790000001");
    const next = await customer("Second Holder", "0790000002");
    await t.admin.execute(sql`update accounts.account_holder set valid_from = '2025-01-01' where account_id = ${holder.accountId}`);
    await staff().accounts.changeName({ accountId: holder.accountId, customerId: next.customerId, effectiveDate: "2025-06-15", reason: "Transfer of ownership" });
    const first = await withTenant(t.app, A, (tx) => portalAccounts(tx, [holder.customerId]));
    const second = await withTenant(t.app, A, (tx) => portalAccounts(tx, [next.customerId]));
    const firstOnA = first.find((a) => a.accountId === holder.accountId)!;
    const secondOnA = second.find((a) => a.accountId === holder.accountId)!;
    expect(firstOnA.current).toBe(false);
    expect(firstOnA.periods).toHaveLength(1);
    expect(firstOnA.periods[0]!.validTo).toBe("2025-06-15");
    expect(secondOnA.current).toBe(true);
    expect(secondOnA.periods).toEqual([{ validFrom: "2025-06-15", validTo: null }]);
    // The new holder's own account list does not contain the old holder's other things, and nobody sees a stranger's account.
    expect(await withTenant(t.app, A, (tx) => heldPeriods(tx, [holder.customerId], bob.accountId))).toEqual([]);
    expect(await withTenant(t.app, A, (tx) => portalAccounts(tx, []))).toEqual([]);
    // And through the API: the former holder's session still sees the account, flagged not current.
    const token = await signIn("0790000001", "254790000001");
    const me = await portalAs(token).portal.me();
    expect(me.accounts.find((a) => a.accountId === holder.accountId)).toMatchObject({ current: false });
    expect(JSON.stringify(me)).not.toContain("Second Holder");
  });
});

describe("audit and logs", () => {
  it("records sign-in and claim redemption without phone numbers or codes", async () => {
    const entries = await rows(sql`select action, subject_id, before, after, reason, actor_label from kernel.audit_log where organization_id = ${A} and action like 'portal.%'`);
    const actions = new Set(entries.map((e) => e.action));
    expect(actions).toContain("portal.sign_in");
    expect(actions).toContain("portal.claim_redeemed");
    expect(actions).toContain("portal.otp_requested");
    // Entries hold random UUIDs, whose digits can contain "0711" by chance: look for a phone number as a run of digits that is not part of a longer one, outside UUIDs.
    const text = JSON.stringify(entries).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>");
    for (const phone of [ALICE.msisdn, BOB.msisdn, CAROL_NEW.msisdn, "0711 111 111", "0711111111", "0722222222"]) expect(text, phone).not.toMatch(new RegExp(`(?<!\\d)${phone.replace(/\s/g, "\\s?")}(?!\\d)`));
    const stored = await rows(sql`select code_hash from portal.otp_challenge`);
    expect(stored.every((r) => /^[0-9a-f]{64}$/.test(r.code_hash))).toBe(true);
    const rate = await rows(sql`select key_hash from portal.rate_event`);
    // Keyed hashes (random hex, which can contain any digits): what matters is that every key is a hash, never a phone number or an address.
    expect(rate.every((r) => /^[0-9a-f]{64}$/.test(r.key_hash))).toBe(true);
    for (const e of entries.filter((x) => x.action === "portal.sign_in")) expect(e.actor_label).toMatch(/^Portal (identity|visitor)/);
  });
});
