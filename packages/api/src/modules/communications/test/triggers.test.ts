import { enqueueEvent, withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

process.env.COMMUNICATIONS_CREDENTIALS_KEY = randomBytes(32).toString("base64");

import { setEntitlements } from "../../../kernel/entitlement-store";
import { drainOutbox } from "../../../kernel/events";
import { runJobs } from "../../../kernel/jobs";
import { addMember, callerFor, type Member } from "../../../test-support";
import { consumers, jobs } from "../../../wiring";
import { receiveCallback } from "../callbacks";
import { fakeSms } from "../providers";
import { previewTemplate, templateProblems } from "../templates";
import { keywordAction } from "../worklists";
import { smsSegments } from "../render";

let t: TestDatabase;
let owner: Member;
let clerk: Member;
let token: string;
const A = tenants.a.id;
const B = tenants.b.id;

beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, A, "owner");
  clerk = await addMember(t, A, "clerk");
  await setEntitlements(t.app, A, ["communications", "accounts"]);
  await setEntitlements(t.app, B, []);
  const caller = callerFor(t, owner);
  token = (await caller.communications.providers.set({ provider: "fake", credentials: { unitCost: 80, currency: "KES" }, expectedVersion: 0, reason: "test" })).callbackToken!;
  await caller.communications.templates.seedDefaults();
});
afterAll(() => t?.stop());
beforeEach(async () => {
  fakeSms.reset();
  await t.admin.execute(sql`insert into communications.wallet_ledger (organization_id, kind, amount, currency, reference) values (${A}, 'top_up', 10000, 'KES', ${`top-${randomUUID()}`})`);
});

const run = async () => {
  await drainOutbox(t.app, consumers);
  return runJobs(t.app, jobs, { batch: 50 });
};
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const rows = (query: ReturnType<typeof sql>) => t.admin.execute<Row>(query);
const messagesOf = (ref: string) => rows(sql`select * from communications.message where organization_id = ${A} and subject_ref like ${`${ref}%`} order by created_at`);
const fallbacksOf = (ref: string) => rows(sql`select * from communications.fallback_queue where organization_id = ${A} and subject_ref = ${ref}`);

/** Sets `communications.triggers` at its next version. */
async function setTriggers(value: unknown) {
  const caller = callerFor(t, owner);
  const history = await caller.config.history({ key: "communications.triggers" });
  await caller.config.set({ key: "communications.triggers", value, expectedVersion: history.length });
}

async function customer(phone: string | null) {
  const caller = callerFor(t, owner);
  const c = await caller.accounts.customers.create({ type: "person", name: "Wanjiru Kamau", contacts: phone ? [{ channel: "phone", value: phone, isPrimary: true }] : [] });
  return caller.accounts.create({ customerId: c.id });
}

const invoiceIssued = (accountId: string, overrides: Record<string, unknown> = {}) => {
  const documentId = randomUUID();
  const payload = { documentId, number: "INV-000042", accountId, invoiceTypeId: randomUUID(), currency: "KES", total: "125000", issuedOn: "2026-11-01", dueOn: "2026-11-20", periodFrom: null, periodTo: null, issuedByUserId: null, kind: "invoice", relatedDocumentId: null, replacesDocumentId: null, ...overrides };
  return { documentId, publish: () => withTenant(t.app, A, (tx) => enqueueEvent(tx, { organizationId: A, type: "billing.document_issued", version: 1, payload })) };
};

describe("template rules (N-07, pure)", () => {
  it("validates placeholders, previews with sample data and counts segments", () => {
    expect(templateProblems("billing.invoice_issued", "Hi {{name}} {{bogus}}")[0]).toMatch(/Unknown placeholder.*bogus/);
    expect(templateProblems("campaign.custom", "Hi {{anything}}")).toEqual([]);
    expect(templateProblems("campaign.custom", "Hi {{name")[0]).toMatch(/not closed/);
    expect(previewTemplate("billing.invoice_issued", "Bill {{invoiceNumber}} for {{name}}")).toMatchObject({ text: "Bill INV-000042 for Wanjiru Kamau", missing: [], problems: [] });
    expect(previewTemplate("campaign.custom", "Hi {{name}}")).toMatchObject({ text: null, missing: ["name"] });
    expect(smsSegments("a".repeat(160)).segments).toBe(1);
    expect(smsSegments("a".repeat(161)).segments).toBe(2);
    expect(smsSegments("Habari ✓").encoding).toBe("ucs2");
  });

  it("matches whole-message keywords only", () => {
    const cfg = { optOutKeywords: ["STOP"], optInKeywords: ["START"] };
    expect(keywordAction(" stop ", cfg)).toBe("opt_out");
    expect(keywordAction("please stop", cfg)).toBeNull();
    expect(keywordAction("Start", cfg)).toBe("opt_in");
  });
});

describe("template management (N-07)", () => {
  it("seeds the defaults in en and sw once, versions every save and refuses a stale or invalid one", async () => {
    const caller = callerFor(t, owner);
    const list = await caller.communications.templates.list();
    expect(list.filter((x) => x.channel === "sms").map((x) => `${x.key}:${x.language}`).sort()).toEqual([
      "billing.invoice_issued:en",
      "billing.invoice_issued:sw",
      "collections.disconnection_executed:en",
      "collections.disconnection_executed:sw",
      "collections.final_notice:en",
      "collections.final_notice:sw",
      "collections.reconnection_done:en",
      "collections.reconnection_done:sw",
      "collections.reminder:en",
      "collections.reminder:sw",
      "metering.reading_reminder:en",
      "metering.reading_reminder:sw",
      "payments.receipt:en",
      "payments.receipt:sw",
      "portal.complaint_update:en",
      "portal.complaint_update:sw",
      "portal.otp:en",
      "portal.otp:sw",
      "portal.reading_confirmed:en",
      "portal.reading_confirmed:sw",
      "portal.reading_corrected:en",
      "portal.reading_corrected:sw",
      "portal.reading_received:en",
      "portal.reading_received:sw",
      "work_orders.assigned:en",
      "work_orders.assigned:sw",
    ]);
    expect(await caller.communications.templates.seedDefaults()).toEqual({ created: 0 });

    const bill = list.find((x) => x.key === "billing.invoice_issued" && x.language === "en")!;
    const saved = await caller.communications.templates.save({ key: bill.key, language: "en", body: "Bill {{invoiceNumber}}: {{currency}} {{amount}} for {{accountNumber}}.", expectedVersion: 1, note: "Shorter" });
    expect(saved).toMatchObject({ version: 2 });
    // Saving the same text again changes nothing.
    expect(await caller.communications.templates.save({ key: bill.key, language: "en", body: saved.body, expectedVersion: 2 })).toMatchObject({ version: 2 });
    const versions = await caller.communications.templates.versions({ templateId: bill.id });
    expect(versions.map((v) => v.version)).toEqual([2, 1]);
    expect(versions[0]!.note).toBe("Shorter");
    await expect(caller.communications.templates.save({ key: bill.key, language: "en", body: "x", expectedVersion: 1 })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(caller.communications.templates.save({ key: bill.key, language: "en", body: "Hi {{nope}}", expectedVersion: 2 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.communications.templates.save({ key: "campaign.new", language: "sw", body: "Habari", expectedVersion: 3 })).rejects.toMatchObject({ code: "CONFLICT" });
    const preview = await caller.communications.templates.preview({ key: bill.key, body: saved.body });
    expect(preview.text).toContain("INV-000042");
    // The history is append-only.
    await expect(t.app.execute(sql`delete from communications.template_version`)).rejects.toThrow();
    await expect(callerFor(t, clerk).communications.templates.save({ key: bill.key, language: "en", body: "x", expectedVersion: 2 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Restore the default for the tests below.
    await caller.communications.templates.save({ key: bill.key, language: "en", body: "Dear {{name}}, your water bill {{invoiceNumber}} for account {{accountNumber}} is {{currency}} {{amount}}, due {{dueDate}}. Thank you.", expectedVersion: 2 });
  });
});

describe("bill trigger (N-01)", () => {
  it("sends one message per invoice, however often the event arrives, and not for credit notes", async () => {
    const account = await customer("0712345678");
    const inv = invoiceIssued(account.id);
    await inv.publish();
    await inv.publish();
    await run();
    const [msg, ...rest] = await messagesOf(inv.documentId);
    expect(rest).toHaveLength(0);
    expect(msg).toMatchObject({ status: "submitted", purpose: "invoice", subject_type: "invoice", recipient: "254712345678", account_id: account.id });
    expect(msg!.body).toBe(`Dear Wanjiru Kamau, your water bill INV-000042 for account ${account.number} is KES 1250.00, due 2026-11-20. Thank you.`);
    expect(fakeSms.sent).toHaveLength(1);

    // A second event for the same invoice (a different outbox id) is the same message.
    await withTenant(t.app, A, (tx) => enqueueEvent(tx, { organizationId: A, type: "billing.document_issued", version: 1, payload: { documentId: inv.documentId, number: "INV-000042", accountId: account.id, invoiceTypeId: randomUUID(), currency: "KES", total: "125000", issuedOn: "2026-11-01", dueOn: null, periodFrom: null, periodTo: null, issuedByUserId: null, kind: "invoice", relatedDocumentId: null, replacesDocumentId: null } }));
    const credit = invoiceIssued(account.id, { kind: "credit_note" });
    await credit.publish();
    await run();
    expect(await messagesOf(inv.documentId)).toHaveLength(1);
    expect(await messagesOf(credit.documentId)).toHaveLength(0);
    expect(fakeSms.sent).toHaveLength(1);
  });

  it("lists an account without a usable phone instead of dropping it (N-04)", async () => {
    const account = await customer(null);
    const inv = invoiceIssued(account.id);
    await inv.publish();
    await run();
    expect(await messagesOf(inv.documentId)).toHaveLength(0);
    expect((await fallbacksOf(inv.documentId))[0]).toMatchObject({ reason: "no_phone", route: "print", purpose: "invoice", account_id: account.id });
  });

  it("does nothing when switched off, and is harmless when Communications or Accounts is not licensed", async () => {
    const account = await customer("0722000333");
    await setTriggers({ billReady: { enabled: false } });
    const off = invoiceIssued(account.id);
    await off.publish();
    await run();
    expect(await messagesOf(off.documentId)).toHaveLength(0);
    expect(await fallbacksOf(off.documentId)).toHaveLength(0);
    await setTriggers({});

    await setEntitlements(t.app, A, ["accounts"]);
    const unlicensed = invoiceIssued(account.id);
    await unlicensed.publish();
    await expect(run()).resolves.toMatchObject({ failed: 0 });
    expect(await messagesOf(unlicensed.documentId)).toHaveLength(0);

    // Without Accounts the contact cannot be found: listed with a reason, not an error.
    await setEntitlements(t.app, A, ["communications"]);
    const noAccounts = invoiceIssued(account.id);
    await noAccounts.publish();
    await expect(run()).resolves.toMatchObject({ failed: 0 });
    expect((await fallbacksOf(noAccounts.documentId))[0]).toMatchObject({ reason: "no_phone" });
    await setEntitlements(t.app, A, ["communications", "accounts"]);
  });
});

describe("bill trigger per invoice type (N-01)", () => {
  async function types() {
    const out: Record<string, string> = {};
    for (const code of ["usage", "materials", "penalty"]) {
      await t.admin.execute(sql`insert into tariffs.invoice_type (organization_id, code, name, applies_to) values (${A}, ${code}, ${code}, 'account') on conflict (organization_id, code) do nothing`);
      out[code] = (await rows(sql`select id from tariffs.invoice_type where organization_id = ${A} and code = ${code}`))[0]!.id;
    }
    return out as Record<"usage" | "materials" | "penalty", string>;
  }

  it("sends monthly bills, not materials, by default; the organization's choices win; replay decides the same", async () => {
    await setEntitlements(t.app, A, ["communications", "accounts", "tariffs"]);
    const ty = await types();
    const account = await customer("0733111222");
    await setTriggers({});
    const monthly = invoiceIssued(account.id, { invoiceTypeId: ty.usage });
    const materials = invoiceIssued(account.id, { invoiceTypeId: ty.materials });
    const penalty = invoiceIssued(account.id, { invoiceTypeId: ty.penalty });
    for (const e of [monthly, materials, penalty, materials]) await e.publish();
    await run();
    expect(await messagesOf(monthly.documentId)).toHaveLength(1);
    expect(await messagesOf(penalty.documentId)).toHaveLength(1);
    expect(await messagesOf(materials.documentId)).toHaveLength(0);
    // Skipped quietly: no fallback entry, no exception.
    expect(await fallbacksOf(materials.documentId)).toHaveLength(0);

    // Stored settings that predate the field still read the same (backward compatible).
    await setTriggers({ billReady: { enabled: true }, readingReminder: { enabled: true } });
    const again = invoiceIssued(account.id, { invoiceTypeId: ty.materials });
    await again.publish();
    await run();
    expect(await messagesOf(again.documentId)).toHaveLength(0);

    // Materials on, penalty off.
    await setTriggers({ billReady: { enabled: true, invoiceTypes: { materials: true, penalty: false } } });
    const onMaterials = invoiceIssued(account.id, { invoiceTypeId: ty.materials });
    const offPenalty = invoiceIssued(account.id, { invoiceTypeId: ty.penalty });
    await onMaterials.publish();
    await offPenalty.publish();
    await run();
    expect(await messagesOf(onMaterials.documentId)).toHaveLength(1);
    expect(await messagesOf(offPenalty.documentId)).toHaveLength(0);

    // The master switch still wins over a type switched on.
    await setTriggers({ billReady: { enabled: false, invoiceTypes: { usage: true } } });
    const masterOff = invoiceIssued(account.id, { invoiceTypeId: ty.usage });
    await masterOff.publish();
    await run();
    expect(await messagesOf(masterOff.documentId)).toHaveLength(0);
    await setTriggers({});
    await setEntitlements(t.app, A, ["communications", "accounts"]);
  });

  it("an unknown invoice type id, or Tariffs not licensed, follows the master switch", async () => {
    const account = await customer("0733111444");
    await setTriggers({});
    const unknown = invoiceIssued(account.id);
    await unknown.publish();
    await run();
    expect(await messagesOf(unknown.documentId)).toHaveLength(1);
  });
});

describe("reading reminder trigger (N-06)", () => {
  it("sends one reminder per service point and cycle when Metering asks for a self-reading", async () => {
    const account = await customer("0733111222");
    const servicePointId = randomUUID();
    const publish = () =>
      withTenant(t.app, A, (tx) => enqueueEvent(tx, { organizationId: A, type: "metering.self_read_prompt_due", version: 1, payload: { servicePointId, accountId: account.id, consecutiveMisses: 2, cycleDate: "2026-11-30" } }));
    await publish();
    await publish();
    await run();
    const [msg, ...rest] = await messagesOf(servicePointId);
    expect(rest).toHaveLength(0);
    expect(msg).toMatchObject({ purpose: "reading_request", status: "submitted", subject_type: "reading_reminder" });
    expect(msg!.body).toContain(account.number);
  });

  it("the route job skips quietly without Metering or a snapshot", async () => {
    const caller = callerFor(t, owner);
    const input = { routeId: randomUUID(), cycleDate: "2026-11-30" };
    expect(await caller.communications.reminders.requestForRoute(input)).toEqual({ queued: true });
    expect(await caller.communications.reminders.requestForRoute(input)).toEqual({ queued: true });
    await expect(runJobs(t.app, jobs, { batch: 50 })).resolves.toMatchObject({ failed: 0 });
    const done = await rows(sql`select result from kernel.job where organization_id = ${A} and type = 'communications.reading_reminders'`);
    expect(done).toHaveLength(1);
    expect(JSON.stringify(done[0]!.result)).toMatch(/Metering is not licensed/);
  });
});

describe("retry, fallback and opt-out (N-01, N-03, N-04, N-07)", () => {
  it("retries a failed message as the same message: no duplicate, one charge, entry and exception resolved", async () => {
    const caller = callerFor(t, owner);
    fakeSms.behavior = () => "reject_permanent";
    const account = await customer("0744000111");
    const inv = invoiceIssued(account.id);
    await inv.publish();
    await run();
    const [failed] = await messagesOf(inv.documentId);
    expect(failed).toMatchObject({ status: "failed" });
    expect((await fallbacksOf(inv.documentId))[0]).toMatchObject({ reason: "delivery_failed", resolved_at: null });

    fakeSms.behavior = () => "accept";
    await expect(caller.communications.messages.retry({ messageId: randomUUID() })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await caller.communications.messages.retry({ messageId: failed!.id })).toMatchObject({ id: failed!.id, status: "queued" });
    await run();
    const after = await messagesOf(inv.documentId);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: failed!.id, status: "submitted", attempts: 1 });
    expect(fakeSms.sent).toHaveLength(1);
    expect((await fallbacksOf(inv.documentId))[0]).toMatchObject({ resolution: "Retried" });
    expect((await rows(sql`select status from kernel.exception where organization_id = ${A} and dedupe_key = ${`communications.failed:${failed!.id}`}`))[0]).toMatchObject({ status: "resolved" });
    // Only a failed message can be retried.
    await expect(caller.communications.messages.retry({ messageId: failed!.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(callerFor(t, clerk).communications.messages.retry({ messageId: failed!.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("never sends to an opted-out number; lifting the opt-out lets messages through; retry refuses an opted-out recipient", async () => {
    const caller = callerFor(t, owner);
    const account = await customer("0755000222");
    expect(await caller.communications.optOuts.add({ address: "0755 000 222", reason: "Called the office" })).toEqual({ created: true });
    expect(await caller.communications.optOuts.add({ address: "254755000222" })).toEqual({ created: false });
    expect(await caller.communications.optOuts.list()).toMatchObject([{ address: "254755000222", liftedAt: null }]);
    const inv = invoiceIssued(account.id);
    await inv.publish();
    await run();
    expect(fakeSms.sent).toHaveLength(0);
    expect((await fallbacksOf(inv.documentId))[0]).toMatchObject({ reason: "opted_out", route: "portal" });

    // A failed message to an opted-out number cannot be retried.
    await t.admin.execute(sql`insert into communications.message (organization_id, channel, purpose, subject_type, subject_ref, recipient, template_key, language, body, status) values (${A}, 'sms', 'other', 'x', 'oo-retry', '254755000222', 'k', 'en', 'hi', 'queued')`);
    await t.admin.execute(sql`update communications.message set status = 'failed' where subject_ref = 'oo-retry'`);
    const [stuck] = await messagesOf("oo-retry");
    await expect(caller.communications.messages.retry({ messageId: stuck!.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    expect(await caller.communications.optOuts.lift({ address: "0755000222" })).toEqual({ lifted: true });
    expect(await caller.communications.optOuts.list()).toEqual([]);
    expect(await caller.communications.optOuts.list({ active: false })).toMatchObject([{ address: "254755000222" }]);
    const again = invoiceIssued(account.id);
    await again.publish();
    await run();
    expect(fakeSms.sent).toHaveLength(1);
    await expect(callerFor(t, clerk).communications.optOuts.add({ address: "0755000999" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("handles an inbound STOP and START from the provider callback", async () => {
    const caller = callerFor(t, owner);
    const inbound = (body: unknown, tok = token) => receiveCallback(t.app, { provider: "fake", token: tok, kind: "inbound", rawBody: JSON.stringify(body), headers: {} });
    expect((await inbound({ id: "in-1", from: "+254766000333", text: " stop " })).status).toBe(200);
    expect((await inbound({ id: "in-1", from: "+254766000333", text: " stop " })).status).toBe(200); // provider retry
    expect((await inbound({ id: "in-x", from: "+254766000333", text: "stop" }, "bad.token")).status).toBe(401);
    await run();
    expect(await caller.communications.optOuts.list()).toMatchObject([{ address: "254766000333", reason: "Replied stop" }]);
    expect((await rows(sql`select count(*)::int as n from communications.opt_out where organization_id = ${A} and address = '254766000333'`))[0]!.n).toBe(1);

    const account = await customer("0766000333");
    const inv = invoiceIssued(account.id);
    await inv.publish();
    await run();
    expect((await fallbacksOf(inv.documentId))[0]).toMatchObject({ reason: "opted_out" });

    // Free text is ignored; START lifts.
    await inbound({ id: "in-2", from: "+254766000333", text: "thanks for the bill" });
    await run();
    expect(await caller.communications.optOuts.list()).toHaveLength(1);
    await inbound({ id: "in-3", from: "+254766000333", text: "START" });
    await run();
    expect(await caller.communications.optOuts.list()).toEqual([]);
  });

  it("works the fallback queue by route, exports the print list and resolves entries", async () => {
    const caller = callerFor(t, owner);
    const account = await customer(null);
    const inv = invoiceIssued(account.id);
    await inv.publish();
    await run();
    const printed = await caller.communications.fallback.printList({ route: "print" });
    const mine = printed.rows.find((r) => r.detail === "No phone number" && r.accountNumber === account.number)!;
    expect(mine).toMatchObject({ customerName: "Wanjiru Kamau", purpose: "invoice", reason: "no_phone" });
    expect(printed.csv.startsWith("﻿Account,Customer,Notice,Reason,Detail,Queued")).toBe(true);
    expect(printed.csv).toContain(account.number);
    expect((await caller.communications.fallback.printList({ route: "technician" })).rows).toEqual([]);
    expect((await caller.communications.fallback.list({ route: "portal", state: "open" })).every((e) => e.route === "portal")).toBe(true);

    expect(await caller.communications.fallback.resolve({ ids: [mine.id], resolution: "Printed and delivered" })).toEqual({ resolved: 1 });
    expect(await caller.communications.fallback.resolve({ ids: [mine.id], resolution: "again" })).toEqual({ resolved: 0 });
    expect((await caller.communications.fallback.printList({ route: "print" })).rows.find((r) => r.id === mine.id)).toBeUndefined();
    expect(await caller.communications.fallback.list({ state: "resolved" })).toEqual(expect.arrayContaining([expect.objectContaining({ id: mine.id, resolution: "Printed and delivered" })]));
  });
});

describe("bill resend (N-01)", () => {
  it("resends under a new key, limited and configurable; charging the customer is off by default", async () => {
    const caller = callerFor(t, owner);
    const account = await customer("0777111444");
    const inv = invoiceIssued(account.id);
    await inv.publish();
    await run();
    const [original] = await messagesOf(inv.documentId);

    const first = await caller.communications.messages.resend({ messageId: original!.id });
    expect(first.chargeCustomer).toBe(false);
    await caller.communications.messages.resend({ messageId: original!.id, phone: "0788000999" });
    await run();
    const all = await messagesOf(inv.documentId);
    expect(all.map((m) => m.subject_ref)).toEqual([inv.documentId, `${inv.documentId}#resend-1`, `${inv.documentId}#resend-2`]);
    expect(all[2]).toMatchObject({ recipient: "254788000999", body: original!.body, status: "submitted" });
    const published = await rows(sql`select payload from kernel.outbox_event where organization_id = ${A} and type = 'communications.resend_requested' and payload->>'originalMessageId' = ${original!.id}`);
    expect(published).toHaveLength(2);
    expect(published[0]!.payload).toMatchObject({ chargeCustomer: false });

    await caller.communications.messages.resend({ messageId: original!.id });
    await expect(caller.communications.messages.resend({ messageId: original!.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    // A resend is not itself resendable, and only invoice messages are.
    await expect(caller.communications.messages.resend({ messageId: all[1]!.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await setTriggers({ resend: { allowed: true, maxPerInvoice: 9, chargeCustomer: true } });
    expect(await caller.communications.messages.resend({ messageId: original!.id })).toMatchObject({ chargeCustomer: true });
    await setTriggers({ resend: { allowed: false } });
    await expect(caller.communications.messages.resend({ messageId: original!.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("unlicensed Communications", () => {
  it("answers NOT_FOUND on every new procedure", async () => {
    const other = callerFor(t, await addMember(t, B, "owner"));
    const id = randomUUID();
    await expect(other.communications.templates.list()).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(other.communications.templates.seedDefaults()).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(other.communications.optOuts.list()).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(other.communications.messages.retry({ messageId: id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(other.communications.fallback.printList()).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(other.communications.reminders.requestForRoute({ routeId: id, cycleDate: "2026-11-30" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
