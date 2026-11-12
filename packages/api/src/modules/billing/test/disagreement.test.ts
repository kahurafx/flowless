import { withTenant } from "@flowless/db";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drainOutbox } from "../../../kernel/events";
import { runJobs, type JobDef } from "../../../kernel/jobs";
import { consumers, jobs } from "../../../wiring";
import { accountsWithOpenDisagreement } from "../../metering";
import { expectCode, setupBillingEnv, type BillingEnv } from "./test-support";

// Phase 9 P4: a customer's reading that disagrees with the meter reader's, resolved, with a bill already issued (M-03, M-11, B-14).

let env: BillingEnv;
const at = (iso: string) => new Date(`${iso}T08:00:00Z`);
const HISTORY: [string, number][] = [["2024-12-31", 105], ["2025-01-31", 115], ["2025-02-27", 130]];

beforeAll(async () => {
  env = await setupBillingEnv({ metering: true });
  const scheme = await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" });
  schemeId = scheme.id;
  const current = (await env.admin.config.list()).find((s) => s.key === "billing.policy");
  await env.admin.config.set({ key: "billing.policy", value: { ...(current?.value as object), usageInvoiceTypeCode: "water_bill" }, expectedVersion: current?.version ?? 0 });
});
afterAll(() => env?.t.stop());
let schemeId: string;

const newRoute = async () => (await env.admin.hierarchy.createRoute({ code: `R-${randomUUID().slice(0, 6)}`, name: "Route" })).id;
async function account(routeId: string) {
  const customer = await env.admin.accounts.customers.create({ type: "person", name: `Holder ${randomUUID().slice(0, 6)}` });
  const acct = await env.admin.accounts.create({ customerId: customer.id, categoryId: env.categoryId });
  await env.admin.accounts.activate({ accountId: acct.id, reason: "Test", override: true });
  const sp = await env.admin.accounts.servicePoints.create({ accountId: acct.id, address: "Plot 1", schemeId, routeId, connectionStatus: "CONNECTED" });
  const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
  await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: sp.id, installedAt: at("2024-12-01"), initialReading: { value: 100 } });
  const ids: Record<string, string> = {};
  for (const [date, value] of HISTORY) ids[date] = (await env.admin.metering.readings.record({ meterId: meter.id, value, readAt: at(date), source: "technician" })).reading.id;
  return { accountId: acct.id, meterId: meter.id, readingIds: ids };
}
const drainJobs = async (defs: readonly JobDef[] = jobs) => {
  for (let i = 0; i < 50; i++) if ((await runJobs(env.t.app, defs, { batch: 100 })).claimed === 0) return;
};
async function bill(routeId: string, period: string) {
  const cycleId = (await env.admin.billing.cycles.open({ routeId, period })).cycle.id;
  for (const to of ["reading_window", "validation", "estimation", "calculation"] as const) await env.admin.billing.cycles.advance({ cycleId, to });
  await drainJobs();
  return cycleId;
}
const queue = (dedupe: string) => env.rows<{ status: string; type: string; owner_user_id: string | null }>(sql`select status, type, owner_user_id from kernel.exception where dedupe_key = ${dedupe}`);
const count = async (query: ReturnType<typeof sql>) => Number((await env.rows<{ n: string }>(query))[0]!.n);
const customerReading = (a: { meterId: string }, value: number, date = "2025-02-28") => env.admin.metering.readings.record({ id: randomUUID(), meterId: a.meterId, value, readAt: at(date), source: "customer", photoFileId: undefined });

/** The correction items on an account now. Accounts created after another account's cycle closed February get one from their own history (readings dated in the closed month), so tests compare with this baseline. */
const corrections = async (accountId: string) => {
  await drainOutbox(env.t.app, consumers);
  return queue(`correction:${accountId}:2025-02`);
};

async function billedAccount() {
  const route = await newRoute();
  const a = await account(route);
  const cycleId = await bill(route, "2025-02");
  const outcome = (await env.admin.billing.cycles.accounts({ cycleId, limit: 500 })).rows.find((r) => r.accountId === a.accountId)!;
  expect(outcome).toMatchObject({ outcome: "billed" });
  const original = await env.admin.billing.documents.get({ id: outcome.documentId! });
  return { ...a, original };
}

describe("a customer's reading against a billed cycle", () => {
  it("opens a case without touching the bill; accepting the customer's reading corrects the bill exactly once and the next cycle follows the new reading", async () => {
    const a = await billedAccount();
    const docsBefore = await count(sql`select count(*)::text n from billing.document where account_id = ${a.accountId}`);
    const sent = await customerReading(a, 125);
    expect(sent.reading).toMatchObject({ value: 125, status: "valid", cleared: false });
    expect(sent.reading.flags).toEqual(expect.arrayContaining(["CYCLE_CONFLICT", "CLOSED_PERIOD"]));

    const [open] = await env.admin.metering.disagreements.list({ state: "open", accountId: a.accountId });
    expect(open).toMatchObject({ state: "open", reason: "lower", origin: "detected", priority: "normal" });
    const view = await env.admin.metering.disagreements.get({ id: open!.id });
    expect(view).toMatchObject({ reference: open!.reference, billing: { billed: true, invoiceNumber: a.original.number }, comparison: { agree: false, reason: "lower", difference: -5 } });
    expect(view.staffReading).toMatchObject({ value: 130, cleared: true });
    expect(view.customerReading).toMatchObject({ value: 125, cleared: false });
    expect(await queue(`reading:${sent.reading.id}`)).toMatchObject([{ status: "open", type: "READING_DISAGREEMENT" }]);
    // Nothing billed moved, and no correction is asked for yet.
    expect(await count(sql`select count(*)::text n from billing.document where account_id = ${a.accountId}`)).toBe(docsBefore);
    await drainOutbox(env.t.app, consumers);
    expect(await queue(`correction:${a.accountId}:2025-02`)).toEqual([]);
    // The open case is visible to Collections.
    const open1 = await withTenant(env.t.app, env.orgA, (tx) => accountsWithOpenDisagreement(tx, [a.accountId]));
    expect(open1.get(a.accountId)).toMatchObject([{ reference: open!.reference }]);
    // The reading in the case cannot be decided with approve or void behind the case's back.
    await expectCode(env.admin.metering.readings.approve({ readingId: sent.reading.id, reason: "x" }), "PRECONDITION_FAILED", /disagreement/);
    await expectCode(env.admin.metering.readings.void({ readingId: sent.reading.id, reason: "x" }), "PRECONDITION_FAILED", /disagreement/);
    // Only an approver resolves.
    await expectCode(env.clerk().metering.disagreements.acceptCustomer({ id: open!.id, reason: "The photo is clear" }), "FORBIDDEN");

    const done = await env.admin.metering.disagreements.acceptCustomer({ id: open!.id, reason: "The photo shows 125 on the dial" });
    expect(done).toMatchObject({ outcome: "accepted_customer", billed: true, replayed: false });
    // The technician's reading is superseded (a status row), the replacement stands at the technician's time; nothing was edited or deleted.
    expect(await env.admin.metering.readings.get({ readingId: a.readingIds["2025-02-27"]! })).toMatchObject({ value: 130, status: "superseded", cleared: false });
    const replacement = await env.admin.metering.readings.get({ readingId: done.resultReadingId! });
    expect(replacement).toMatchObject({ value: 125, status: "valid", cleared: true, previousValue: 115, units: 10, replacesReadingId: a.readingIds["2025-02-27"] });
    expect(replacement.readAt.toISOString()).toBe(at("2025-02-27").toISOString());
    expect(await env.admin.metering.readings.get({ readingId: sent.reading.id })).toMatchObject({ value: 125, status: "valid", cleared: false });
    expect(await queue(`reading:${sent.reading.id}`)).toMatchObject([{ status: "resolved" }]);
    expect(await env.admin.metering.disagreements.list({ state: "open", accountId: a.accountId })).toEqual([]);
    expect((await withTenant(env.t.app, env.orgA, (tx) => accountsWithOpenDisagreement(tx, [a.accountId]))).size).toBe(0);

    // Billing's own rule asks for the correction, once; the existing staff path posts it, once.
    await drainOutbox(env.t.app, consumers);
    expect(await queue(`correction:${a.accountId}:2025-02`)).toMatchObject([{ status: "open", type: "CORRECTION_NEEDED" }]);
    const balanceBefore = (await env.admin.billing.balance({ accountId: a.accountId })).balance;
    const key = randomUUID();
    const posted = await env.accountant().billing.corrections.post({ id: key, accountId: a.accountId, period: "2025-02" });
    if (posted.outcome !== "posted") throw new Error("expected a posted correction");
    expect(posted.documents).toMatchObject([{ kind: "credit_note", total: -(5n * 9600n), relatedDocumentId: a.original.id }]);
    expect((await env.admin.billing.balance({ accountId: a.accountId })).balance).toBe(balanceBefore - 48_000n);
    expect(await env.accountant().billing.corrections.post({ id: key, accountId: a.accountId, period: "2025-02" })).toMatchObject({ outcome: "posted", replayed: true });
    expect(await env.accountant().billing.corrections.post({ id: randomUUID(), accountId: a.accountId, period: "2025-02" })).toMatchObject({ outcome: "nothing" });
    expect((await env.admin.billing.balance({ accountId: a.accountId })).balance).toBe(balanceBefore - 48_000n);
    expect((await queue(`correction:${a.accountId}:2025-02`))[0]!.status).toBe("resolved");

    // Resolving again changes nothing; resolving the other way is refused; the outcome was published once.
    expect(await env.admin.metering.disagreements.acceptCustomer({ id: open!.id, reason: "again" })).toMatchObject({ replayed: true });
    await expectCode(env.admin.metering.disagreements.confirmStaff({ id: open!.id, reason: "the other way" }), "PRECONDITION_FAILED", /other way/);
    expect(await count(sql`select count(*)::text n from kernel.outbox_event where type = 'metering.reading_disagreement_resolved' and payload->>'disagreementId' = ${open!.id}`)).toBe(1);

    // The next reading's consumption is derived from the replacement: 145 - 125 = 20, never 145 - 130 = 15 and never counted twice.
    const next = await env.admin.metering.readings.record({ id: randomUUID(), meterId: a.meterId, value: 145, readAt: at("2025-03-30"), source: "technician" });
    expect(next.reading).toMatchObject({ previousValue: 125, units: 20 });
    const span = (await env.admin.metering.readings.list({ meterId: a.meterId, status: "valid" })).filter((r) => r.cleared && r.source !== "estimate");
    expect(span.map((r) => r.value).sort((x, y) => x - y)).toEqual([100, 105, 115, 125, 145]);
  });

  it("confirming the technician's reading leaves the bill and the readings as they were and keeps the customer's on record", async () => {
    const a = await billedAccount();
    const baseline = await corrections(a.accountId);
    const sent = await customerReading(a, 124);
    const [open] = await env.admin.metering.disagreements.list({ state: "open", accountId: a.accountId });
    const reread = await env.admin.metering.disagreements.requestReread({ id: open!.id, reason: "Check the dial again" });
    expect(reread).toMatchObject({ replayed: false });
    expect(await env.admin.metering.disagreements.requestReread({ id: open!.id, reason: "Check the dial again" })).toMatchObject({ replayed: true });
    // The re-read is an exception for the reader, and the case stays open.
    expect(await queue(`reread:${open!.id}`)).toMatchObject([{ status: "open", type: "READING_EXCEPTION" }]);
    expect((await env.admin.metering.disagreements.get({ id: open!.id })).rereadRequested).toBe(true);

    const docs = await count(sql`select count(*)::text n from billing.document where account_id = ${a.accountId}`);
    const done = await env.admin.metering.disagreements.confirmStaff({ id: open!.id, reason: "The reader's photo shows 130" });
    expect(done).toMatchObject({ outcome: "confirmed_staff", billed: true });
    expect(await env.admin.metering.readings.get({ readingId: a.readingIds["2025-02-27"]! })).toMatchObject({ value: 130, status: "valid", cleared: true });
    expect(await env.admin.metering.readings.get({ readingId: sent.reading.id })).toMatchObject({ status: "valid", cleared: false });
    expect(await corrections(a.accountId)).toEqual(baseline);
    expect(await count(sql`select count(*)::text n from billing.document where account_id = ${a.accountId}`)).toBe(docs);
    expect(await queue(`reread:${open!.id}`)).toMatchObject([{ status: "resolved" }]);
    await expectCode(env.admin.metering.disagreements.requestReread({ id: open!.id, reason: "late" }), "PRECONDITION_FAILED");
  });

  it("with no bill yet, accepting the customer's reading just makes it the cleared reading: no correction is asked for", async () => {
    const route = await newRoute();
    const a = await account(route);
    const baseline = await corrections(a.accountId);
    const sent = await customerReading(a, 122);
    const [open] = await env.admin.metering.disagreements.list({ state: "open", accountId: a.accountId });
    expect((await env.admin.metering.disagreements.get({ id: open!.id })).billing).toMatchObject({ billed: false });
    expect(await env.admin.metering.disagreements.acceptCustomer({ id: open!.id, reason: "Photo" })).toMatchObject({ outcome: "accepted_customer", billed: false });
    expect(await corrections(a.accountId)).toEqual(baseline);
    expect(sent.reading.accountId).toBe(a.accountId);
  });

  it("a customer reading that agrees with the reader's is stored and marked, and asks Billing for nothing even inside a closed period", async () => {
    const a = await billedAccount();
    const baseline = await corrections(a.accountId);
    const sent = await customerReading(a, 131);
    expect(sent.reading).toMatchObject({ cleared: false });
    expect(sent.reading.flags).toContain("AGREES_WITH_STAFF");
    expect(sent.reading.flags).not.toContain("CYCLE_CONFLICT");
    expect(await env.admin.metering.disagreements.list({ state: "all", accountId: a.accountId })).toEqual([]);
    expect(await corrections(a.accountId)).toEqual(baseline);
  });

  it("is invisible to a limited member outside the account's area, and an unknown id is not found", async () => {
    const a = await billedAccount();
    await customerReading(a, 120);
    const [open] = await env.admin.metering.disagreements.list({ state: "open", accountId: a.accountId });
    expect(open).toBeTruthy();
    await expectCode(env.admin.metering.disagreements.get({ id: randomUUID() }), "NOT_FOUND");
    // Found by the reading id (the exception's subject), either side; unknown is null; hidden from the outsider.
    const full = await env.admin.metering.disagreements.get({ id: open!.id });
    expect(await env.admin.metering.disagreements.byReading({ readingId: full.customerReading.id })).toMatchObject({ id: open!.id, reference: open!.reference, state: "open" });
    expect(await env.admin.metering.disagreements.byReading({ readingId: full.staffReading.id })).toMatchObject({ id: open!.id });
    expect(await env.admin.metering.disagreements.byReading({ readingId: randomUUID() })).toBeNull();
    await expectCode(env.outsider().metering.disagreements.byReading({ readingId: full.customerReading.id }), "NOT_FOUND");
    await expectCode(env.outsider().metering.disagreements.get({ id: open!.id }), "NOT_FOUND");
  });
});
