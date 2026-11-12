import { withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { systemEnv } from "../../../kernel/action-env";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { drainOutbox } from "../../../kernel/events";
import { createMemoryStorage } from "../../../kernel/storage";
import { createCaller } from "../../../root";
import { addMember, callerFor, type Member } from "../../../test-support";
import { consumers } from "../../../wiring";
import { complaintSummary, linkComplaintCase } from "../index";
import { newSessionToken } from "../secrets";

// Phase 9 P4: customer complaints (U-01): create, follow up, status machine, staff desk, SLA exceptions, notifications, scoping.

let t: TestDatabase;
let owner: Member;
let cashier: Member;
let supervisor: Member;
const A = tenants.a.id;
const staff = () => callerFor(t, owner);
const mem = createMemoryStorage();
const asCustomer = (token: string) => createCaller({ db: t.app, session: null, customerToken: token, clientIp: null, storage: mem.storage });
const code = (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code ?? "ERROR");
let phoneN = 0;

interface Person {
  customerId: string;
  accountId: string;
  token: string;
  identity: string;
}
async function person(name: string): Promise<Person> {
  const typed = `0751${String(300_000 + ++phoneN)}`;
  const c = await staff().accounts.customers.create({ type: "person", name, contacts: [{ channel: "phone", value: typed, isPrimary: true }] });
  const a = await staff().accounts.create({ customerId: c.id });
  const identity = randomUUID();
  const { token, hash } = newSessionToken(A);
  await t.admin.execute(sql`insert into portal.customer_identity (id, organization_id, phone, verified_at) values (${identity}, ${A}, ${`254${typed.slice(1)}`}, now())`);
  await t.admin.execute(sql`insert into portal.identity_customer (organization_id, identity_id, customer_id, via, claim_code_id) values (${A}, ${identity}, ${c.id}, 'claim_code', ${randomUUID()})`);
  await t.admin.execute(sql`insert into portal.portal_session (organization_id, identity_id, token_hash, expires_at) values (${A}, ${identity}, ${hash}, now() + interval '1 day')`);
  await t.admin.execute(sql`update accounts.account_holder set valid_from = '2025-01-01' where account_id = ${a.id}`);
  return { customerId: c.id, accountId: a.id, token, identity };
}
const exceptions = (key: string) => t.admin.execute<{ status: string; type: string; owner_user_id: string | null }>(sql`select status, type, owner_user_id from kernel.exception where dedupe_key = ${key}`);
const sms = async (prefix: string) => {
  await drainOutbox(t.app, consumers);
  return t.admin.execute<{ body: string }>(sql`select body from communications.message where subject_ref like ${`${prefix}%`}`);
};

let alice: Person;
let bob: Person;
beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, A, "owner");
  cashier = await addMember(t, A, "cashier");
  supervisor = await addMember(t, A, "clerk");
  await setEntitlements(t.app, A, ["accounts", "communications", "portal"]);
  await staff().communications.templates.seedDefaults();
  alice = await person("Alice Complaint");
  bob = await person("Bob Other");
});
afterAll(() => t?.stop());

describe("sending a complaint", () => {
  it("offers the configured categories, refuses another, and replays by id", async () => {
    const c = asCustomer(alice.token);
    expect((await c.portal.complaints.categories()).map((x) => x.key)).toEqual(["billing", "meter_reading", "water_supply", "leak", "service", "other"]);
    const id = randomUUID();
    expect(await code(c.portal.complaints.create({ id, category: "weather", body: "Cold" }))).toBe("BAD_REQUEST");
    const made = await c.portal.complaints.create({ id, category: "leak", accountId: alice.accountId, body: "Water is running from the road near my gate" });
    expect(made).toMatchObject({ id, status: "open", statusText: "received", replayed: false });
    expect(made.reference).toMatch(/^CP-[A-Z0-9]{6}$/);
    expect(await c.portal.complaints.create({ id, category: "leak", accountId: alice.accountId, body: "Water is running from the road near my gate" })).toMatchObject({ id, replayed: true, reference: made.reference });
    expect(await code(c.portal.complaints.create({ id, category: "leak", accountId: alice.accountId, body: "Something else" }))).toBe("CONFLICT");
    expect(await code(asCustomer(bob.token).portal.complaints.create({ id, category: "leak", accountId: alice.accountId, body: "Water is running from the road near my gate" }))).toBe("CONFLICT");
    const [{ n }] = (await t.admin.execute<{ n: string }>(sql`select count(*) n from portal.complaint where id = ${id}`)) as unknown as [{ n: string }];
    expect(Number(n)).toBe(1);
  });

  it("is a visible exception with an age and no owner until it is assigned", async () => {
    const id = randomUUID();
    await asCustomer(alice.token).portal.complaints.create({ id, category: "service", body: "Nobody answered the phone" });
    expect(await exceptions(`complaint:${id}`)).toMatchObject([{ status: "open", type: "COMPLAINT_OPEN", owner_user_id: null }]);
    await staff().portal.complaintDesk.assign({ id, userId: supervisor.userId });
    expect(await exceptions(`complaint:${id}`)).toMatchObject([{ status: "open", owner_user_id: supervisor.userId }]);
    expect(await staff().portal.complaintDesk.assign({ id, userId: supervisor.userId })).toMatchObject({ replayed: true });
  });

  it("refuses an assignee who is not a member of the organization (another organization's user, or a stranger)", async () => {
    const id = randomUUID();
    await asCustomer(alice.token).portal.complaints.create({ id, category: "service", body: "Assign me wrongly" });
    expect(await code(staff().portal.complaintDesk.assign({ id, userId: randomUUID() }))).toBe("BAD_REQUEST");
    const other = await addMember(t, tenants.b.id, "clerk");
    expect(await code(staff().portal.complaintDesk.assign({ id, userId: other.userId }))).toBe("BAD_REQUEST");
    expect((await staff().portal.complaintDesk.get({ id })).assigneeUserId).toBeNull();
    // Unassigning needs no member.
    expect(await code(staff().portal.complaintDesk.assign({ id, userId: null }))).toBe("OK");
  });

  it("lets staff link a case and download the photos on the timeline", async () => {
    const photoId = randomUUID();
    const c = asCustomer(alice.token);
    const { file } = await c.portal.uploads.announce({ id: photoId, fileName: "leak.jpg", mimeType: "image/jpeg", sizeBytes: 2048 });
    const [row] = await t.admin.execute<{ storage_key: string }>(sql`select storage_key from kernel.file where id = ${file.id}`);
    mem.put(row!.storage_key, 2048);
    await c.portal.uploads.confirm({ id: photoId });
    const id = randomUUID();
    await c.portal.complaints.create({ id, category: "leak", body: "Leak with a photo", fileIds: [photoId] });
    const photos = await staff().portal.complaintDesk.photos({ id });
    expect(photos).toHaveLength(1);
    expect(photos[0]).toMatchObject({ fileId: photoId, fileName: "leak.jpg", mimeType: "image/jpeg" });
    expect(await code(staff().portal.complaintDesk.photos({ id: randomUUID() }))).toBe("NOT_FOUND");
    expect(await code(callerFor(t, cashier).portal.complaintDesk.photos({ id }))).toBe("FORBIDDEN");
    expect(await staff().portal.complaintDesk.linkCase({ complaintId: id, kind: "dispute", ref: "DSP-9" })).toEqual({ linked: true });
    expect(await staff().portal.complaintDesk.linkCase({ complaintId: id, kind: "dispute", ref: "DSP-9" })).toEqual({ linked: false });
    expect((await staff().portal.complaintDesk.get({ id })).links).toEqual([{ kind: "dispute", ref: "DSP-9" }]);
    expect(await code(callerFor(t, cashier).portal.complaintDesk.linkCase({ complaintId: id, kind: "x", ref: "y" }))).toBe("FORBIDDEN");
  });

  it("keeps a customer to their own complaints and photos, and limits a day's complaints", async () => {
    const id = randomUUID();
    const made = await asCustomer(alice.token).portal.complaints.create({ id, category: "billing", body: "My bill looks wrong" });
    expect(await code(asCustomer(bob.token).portal.complaints.get({ id }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(bob.token).portal.complaints.addNote({ id, body: "Me too" }))).toBe("NOT_FOUND");
    expect((await asCustomer(bob.token).portal.complaints.list()).map((x) => x.id)).not.toContain(id);
    expect((await asCustomer(alice.token).portal.complaints.list()).map((x) => x.reference)).toContain(made.reference);
    // An account that is not theirs, a photo that is not theirs.
    expect(await code(asCustomer(alice.token).portal.complaints.create({ id: randomUUID(), category: "billing", accountId: bob.accountId, body: "Not mine" }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(alice.token).portal.complaints.create({ id: randomUUID(), category: "leak", body: "Photo", fileIds: [randomUUID()] }))).toBe("BAD_REQUEST");
    const settings = await staff().config.history({ key: "portal.complaints" });
    const current = (await staff().config.list()).find((s: { key: string }) => s.key === "portal.complaints") as { value: Record<string, unknown> };
    await staff().config.set({ key: "portal.complaints", value: { ...current.value, perDayLimit: 1 }, expectedVersion: settings.length });
    const carol = await person("Carol Limit");
    await asCustomer(carol.token).portal.complaints.create({ id: randomUUID(), category: "other", body: "One" });
    expect(await code(asCustomer(carol.token).portal.complaints.create({ id: randomUUID(), category: "other", body: "Two" }))).toBe("TOO_MANY_REQUESTS");
    const after = await staff().config.history({ key: "portal.complaints" });
    await staff().config.set({ key: "portal.complaints", value: { ...current.value, perDayLimit: 10 }, expectedVersion: after.length });
  });
});

describe("handling a complaint", () => {
  it("runs the status machine, tells the customer once per change, hides internal notes, and reopens on a follow-up", async () => {
    const id = randomUUID();
    const c = asCustomer(alice.token);
    await c.portal.complaints.create({ id, category: "water_supply", body: "No water since Monday" });
    const desk = staff().portal.complaintDesk;
    expect(await code(desk.setStatus({ id, status: "closed", body: "" }))).toBe("OK");
    // closed is the end
    expect(await code(desk.setStatus({ id, status: "open" }))).toBe("PRECONDITION_FAILED");
    expect(await code(c.portal.complaints.addNote({ id, body: "Still no water" }))).toBe("PRECONDITION_FAILED");

    const id2 = randomUUID();
    await c.portal.complaints.create({ id: id2, category: "water_supply", body: "No water since Tuesday" });
    expect(await code(desk.setStatus({ id: id2, status: "resolved", body: "" }))).toBe("BAD_REQUEST");
    await desk.setStatus({ id: id2, status: "in_progress", body: "A crew is on the way" });
    await desk.respond({ id: id2, body: "Internal: valve key is with Peter", internal: true });
    await desk.respond({ id: id2, body: "The crew will be there by noon." });
    expect(await desk.setStatus({ id: id2, status: "in_progress" })).toMatchObject({ replayed: true });
    await desk.setStatus({ id: id2, status: "resolved", body: "The valve was reopened." });
    expect((await exceptions(`complaint:${id2}`))[0]!.status).toBe("resolved");

    const mine = await c.portal.complaints.get({ id: id2 });
    expect(mine).toMatchObject({ status: "resolved", statusText: "resolved" });
    expect(mine.timeline.map((e) => e.body)).toEqual(["No water since Tuesday", "received", "being handled: A crew is on the way", "The crew will be there by noon.", "resolved: The valve was reopened."]);
    expect(JSON.stringify(mine)).not.toContain("valve key");
    const staffView = await desk.get({ id: id2 });
    expect(staffView.timeline.some((e) => e.internal && e.body.includes("valve key"))).toBe(true);

    // One text per change and reply (status in_progress, reply, resolved), each once.
    const texts = await sms(`portal.complaint:${id2}:`);
    expect(texts).toHaveLength(3);
    expect(texts.map((x) => x.body).join(" ")).toMatch(/resolved/);
    await drainOutbox(t.app, consumers);
    expect(await sms(`portal.complaint:${id2}:`)).toHaveLength(3);

    // A follow-up on a resolved complaint reopens it and puts it back in the queue.
    const reopened = await c.portal.complaints.addNote({ id: id2, body: "It stopped again today" });
    expect(reopened.status).toBe("open");
    expect((await exceptions(`complaint:${id2}`)).some((e) => e.status === "open")).toBe(true);
    expect((await desk.list({ status: "open" })).map((x) => x.id)).toContain(id2);
  });

  it("never changes the original text and records every event with an actor", async () => {
    const id = randomUUID();
    await asCustomer(alice.token).portal.complaints.create({ id, category: "leak", body: "Original words" });
    await expect(withTenant(t.app, A, (tx) => tx.execute(sql`update portal.complaint set body = 'Edited' where id = ${id}`))).rejects.toThrow();
    await expect(withTenant(t.app, A, (tx) => tx.execute(sql`delete from portal.complaint_event where complaint_id = ${id}`))).rejects.toThrow();
    const view = await staff().portal.complaintDesk.get({ id });
    expect(view.body).toBe("Original words");
    expect(view.timeline.map((e) => `${e.kind}:${e.actorKind}`)).toEqual(["created:customer", "status:system"]);
  });

  it("flags a complaint nobody has taken, once, as an overdue exception, and clears it when resolved", async () => {
    const id = randomUUID();
    await asCustomer(alice.token).portal.complaints.create({ id, category: "service", body: "Waiting" });
    await t.admin.execute(sql`update portal.complaint set created_at = now() - interval '3 days' where id = ${id}`);
    const rows = await staff().portal.complaintDesk.list({ overdue: true, unassigned: true });
    expect(rows.find((r) => r.id === id)).toMatchObject({ overdue: "unassigned", ageHours: expect.any(Number) });
    await staff().portal.complaintDesk.list({});
    const flagged = await exceptions(`complaint-overdue:${id}`);
    expect(flagged).toMatchObject([{ status: "open", type: "COMPLAINT_OPEN", owner_user_id: null }]);
    await staff().portal.complaintDesk.assign({ id, userId: supervisor.userId });
    expect((await exceptions(`complaint-overdue:${id}`))[0]!.owner_user_id).toBe(supervisor.userId);
    await staff().portal.complaintDesk.setStatus({ id, status: "resolved", body: "Done" });
    expect((await staff().portal.complaintDesk.list({ overdue: true })).map((r) => r.id)).not.toContain(id);
    await staff().portal.complaintDesk.get({ id });
    expect((await exceptions(`complaint-overdue:${id}`))[0]!.status).toBe("resolved");
  });

  it("needs portal:manage, and a limited member is refused", async () => {
    expect(await code(callerFor(t, cashier).portal.complaintDesk.list({}))).toBe("FORBIDDEN");
    expect(await code(callerFor(t, cashier).portal.complaintDesk.setStatus({ id: randomUUID(), status: "closed" }))).toBe("FORBIDDEN");
  });
});

describe("linking a complaint to a case in another module", () => {
  it("records the link once and shows it in the summary other modules may read", async () => {
    const id = randomUUID();
    await asCustomer(alice.token).portal.complaints.create({ id, category: "billing", accountId: alice.accountId, body: "I dispute this bill" });
    const link = () => withTenant(t.app, A, (tx) => linkComplaintCase(systemEnv(tx, A), { complaintId: id, kind: "dispute", ref: "DSP-1" }));
    expect(await link()).toEqual({ linked: true });
    expect(await link()).toEqual({ linked: false });
    const summary = await withTenant(t.app, A, (tx) => complaintSummary(tx, id));
    expect(summary).toMatchObject({ id, category: "billing", accountId: alice.accountId, status: "open", links: [{ kind: "dispute", ref: "DSP-1" }] });
    expect(JSON.stringify(summary)).not.toContain("dispute this bill");
    // The customer's timeline does not show the link.
    expect(JSON.stringify(await asCustomer(alice.token).portal.complaints.get({ id }))).not.toContain("DSP-1");
    expect(await withTenant(t.app, A, (tx) => complaintSummary(tx, randomUUID()))).toBeNull();
  });
});
