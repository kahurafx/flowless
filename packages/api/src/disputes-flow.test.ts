import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setEntitlements } from "./kernel/entitlement-store";
import { drainOutbox, replayEvents } from "./kernel/events";
import { disputesSchema } from "./modules/collections";
import { expectCode, setupCollectionsEnv, type CollectionsEnv } from "./modules/collections/test/test-support";
import { addMember } from "./test-support";
import { consumers } from "./wiring";

/*
 * Phase 10 N6 (D-04, K-05): dispute cases, inspection and finding, the rebate policy, the two-level approval and the
 * credit note posted through Billing, with Work Orders, Portal and Metering licensed or not.
 */

let env: CollectionsEnv;
let accountant: Awaited<ReturnType<typeof addMember>>;
let accountant2: Awaited<ReturnType<typeof addMember>>;
let manager: Awaited<ReturnType<typeof addMember>>;
let tech: Awaited<ReturnType<typeof addMember>>;
let supervisor: Awaited<ReturnType<typeof addMember>>;
const BASE = ["accounts", "tariffs", "billing", "collections"] as const;
const col = () => env.admin.collections;
const drain = () => drainOutbox(env.t.app, consumers);
const rows = <T = Record<string, any>>(q: ReturnType<typeof sql>) => env.rows<T>(q); // eslint-disable-line @typescript-eslint/no-explicit-any

beforeAll(async () => {
  env = await setupCollectionsEnv();
  accountant = await addMember(env.t, env.orgA, "accountant");
  accountant2 = await addMember(env.t, env.orgA, "accountant");
  manager = await addMember(env.t, env.orgA, "manager");
  tech = await addMember(env.t, env.orgA, "technician");
  supervisor = await addMember(env.t, env.orgA, "supervisor");
});
afterAll(() => env?.t.stop());
beforeEach(async () => {
  await setEntitlements(env.t.app, env.orgA, [...BASE]);
  await setSetting("collections.disputes", disputesSchema.parse({}));
});

async function setSetting(key: string, value: unknown) {
  const current = (await env.admin.config.list()).find((s) => s.key === key)!;
  await env.admin.config.set({ key, value, expectedVersion: current.version });
}
const failures = async (disputeId: string) => (await open("DISPUTE_REBATE_FAILED")).filter((e) => e.dedupe_key === `dispute_rebate:${disputeId}`);
const open = async (type: string) => rows(sql`select dedupe_key, title, owner_user_id from kernel.exception where organization_id = ${env.orgA} and type = ${type} and status <> 'resolved'`);
const balance = async (accountId: string) => (await env.admin.billing.balance({ accountId })).balance;
const reasonsOf = async (accountId: string) => (await col().exclusions.forAccounts({ accountIds: [accountId] }))[0]!.reasons.map((r) => r.reason);
const kinds = async (id: string) => (await col().disputes.get({ id })).events.map((e) => e.kind);

async function newCase(over: Record<string, unknown> = {}) {
  const a = await env.account();
  const doc = await env.bill(a.id);
  const d = await col().disputes.open({ id: randomUUID(), accountId: a.id, billDocumentId: doc.id, summary: "The bill is far too high", ...over });
  return { a, doc, d };
}
/** Level 1 (accountant, billing:approve) then level 2 (manager, collections:approve_rebate, which the accountant role does not hold). */
async function approveBoth(approvalId: string) {
  await env.as(accountant).approvals.approve({ id: approvalId });
  await env.as(manager).approvals.approve({ id: approvalId });
  await drain();
}
const proposal = (id: string, over: Record<string, unknown> = {}) => ({ id, outcome: "partly" as const, rebate: { kind: "percent" as const, bp: 2500 }, reasonCode: "METER_FAULT", note: "Meter ran fast", ...over });

describe("opening a case (D-04)", () => {
  it("opens once per account and bill, replays by id, keeps the account off the disconnection list, and frees it when cancelled", async () => {
    const { a, doc, d } = await newCase();
    expect(d).toMatchObject({ status: "open", origin: "staff", billDocumentId: doc.id, billNumber: doc.number });
    expect(d.reference).toMatch(/^DP-/);
    expect(await reasonsOf(a.id)).toContain("open_dispute");
    await expectCode(col().disputes.open({ accountId: a.id, billDocumentId: doc.id, summary: "again" }), "CONFLICT");
    expect(await col().disputes.open({ id: d.id, accountId: a.id, billDocumentId: doc.id, summary: "again" })).toMatchObject({ id: d.id, replayed: true });
    await expectCode(env.clerk().collections.disputes.open({ accountId: a.id, summary: "x" }), "FORBIDDEN");
    // Another account's bill, a voided bill and a period-only case.
    await expectCode(col().disputes.open({ accountId: a.id, billDocumentId: (await env.bill((await env.account()).id)).id, summary: "x" }), "BAD_REQUEST");
    expect(await col().disputes.open({ accountId: a.id, period: "2025-02", summary: "Period" })).toMatchObject({ status: "open", billDocumentId: null });
    await expectCode(col().disputes.open({ accountId: a.id, period: "2025-02", summary: "dup" }), "CONFLICT");

    await expectCode(col().disputes.cancel({ id: d.id, note: "" }), "BAD_REQUEST");
    expect(await col().disputes.cancel({ id: d.id, note: "Customer withdrew" })).toMatchObject({ status: "cancelled" });
    await expectCode(col().disputes.cancel({ id: d.id, note: "again" }), "PRECONDITION_FAILED");
    await expectCode(col().disputes.note({ id: d.id, note: "late" }), "PRECONDITION_FAILED");
    expect(await kinds(d.id)).toEqual(["opened", "cancelled"]);
    // The bill's case is free again; the period case still holds the account.
    expect(await col().disputes.open({ accountId: a.id, billDocumentId: doc.id, summary: "Again" })).toMatchObject({ status: "open" });
    expect(await reasonsOf(a.id)).toContain("open_dispute");
  });

  it("tolerates Portal and Metering being unlicensed: the references are kept without being checked or linked", async () => {
    const { d } = await newCase({ complaintId: randomUUID(), disagreementId: randomUUID() });
    expect(d).toMatchObject({ origin: "complaint" });
    expect(d.complaintId).toBeTruthy();
    expect(d.disagreementId).toBeTruthy();
  });

  it("checks a complaint and a disagreement while Portal and Metering are licensed", async () => {
    await setEntitlements(env.t.app, env.orgA, [...BASE, "metering", "portal"]);
    const a = await env.account();
    await expectCode(col().disputes.open({ accountId: a.id, summary: "x", complaintId: randomUUID() }), "NOT_FOUND");
    await expectCode(col().disputes.open({ accountId: a.id, summary: "x", disagreementId: randomUUID() }), "BAD_REQUEST");
  });
});

describe("finding, rebate and approval (D-04, K-05)", () => {
  it("posts the rebate as a credit note only after both levels, once, and clears the dispute exclusion", async () => {
    const { a, doc, d } = await newCase();
    // Work Orders unlicensed: no inspection job, the office records the finding by hand.
    await expectCode(col().disputes.requestInspection({ id: d.id }), "PRECONDITION_FAILED", /Work Orders/);
    await col().disputes.recordFinding({ id: d.id, finding: "Meter reads fast", meterCondition: "faulty", meterReading: "00123", evidence: "Photo book page 14" });

    const before = await balance(a.id);
    const decided = await col().disputes.decide(proposal(d.id));
    const expected = (doc.total * 2500n + 5000n) / 10000n;
    expect(decided).toMatchObject({ status: "pending_approval", rebateAmount: expected });
    expect(await balance(a.id)).toBe(before);
    expect(await reasonsOf(a.id)).toContain("open_dispute");
    await expectCode(col().disputes.decide(proposal(d.id)), "PRECONDITION_FAILED");

    await expect(env.admin.approvals.approve({ id: decided.approvalId! })).rejects.toThrow(/own request/);
    await env.as(accountant).approvals.approve({ id: decided.approvalId! });
    await expect(env.as(accountant).approvals.approve({ id: decided.approvalId! })).rejects.toThrow();
    await drain();
    expect((await col().disputes.get({ id: d.id })).status).toBe("pending_approval");
    expect(await balance(a.id)).toBe(before);

    await env.as(manager).approvals.approve({ id: decided.approvalId! });
    await drain();
    const done = await col().disputes.get({ id: d.id });
    expect(done).toMatchObject({ status: "closed", outcome: "partly", rebateAmount: expected });
    expect(done.creditDocumentId).toBeTruthy();
    expect(await balance(a.id)).toBe(before - expected);
    const [credit] = await env.admin.billing.documents.list({ accountId: a.id, kind: "credit_note" });
    expect(credit).toMatchObject({ id: done.creditDocumentId, relatedDocumentId: doc.id, total: -expected });
    expect(await kinds(d.id)).toEqual(["opened", "finding_recorded", "rebate_proposed", "rebate_approved", "rebate_posted"]);
    expect(await reasonsOf(a.id)).not.toContain("open_dispute");
    expect(await failures(d.id)).toEqual([]);

    // Replaying every Collections consumer posts nothing again and raises nothing.
    for (const c of consumers.filter((c) => c.name.startsWith("collections."))) await replayEvents(env.t.app, c, { organizationId: env.orgA });
    expect(await env.admin.billing.documents.list({ accountId: a.id, kind: "credit_note" })).toHaveLength(1);
    expect(await failures(d.id)).toEqual([]);
    expect(await kinds(d.id)).toHaveLength(5);
    await expectCode(col().disputes.retryRebate({ id: d.id }), "PRECONDITION_FAILED");
  });

  it("needs a manager for the second level: two accountants cannot satisfy both", async () => {
    const { d } = await newCase();
    await col().disputes.recordFinding({ id: d.id, finding: "Meter reads fast", meterCondition: "faulty", meterReading: "00123", evidence: "Photo book page 14" });
    const decided = await col().disputes.decide(proposal(d.id));
    await env.as(accountant).approvals.approve({ id: decided.approvalId! });
    await expect(env.as(accountant2).approvals.approve({ id: decided.approvalId! })).rejects.toThrow();
    await drain();
    expect((await col().disputes.get({ id: d.id })).status).toBe("pending_approval");
    await env.as(manager).approvals.approve({ id: decided.approvalId! });
    await drain();
    expect((await col().disputes.get({ id: d.id })).status).toBe("closed");
  });

  it("closes a rejected dispute with no money and no approval", async () => {
    const { a, d } = await newCase();
    await expectCode(col().disputes.decide({ id: d.id, outcome: "rejected", rebate: { kind: "amount", amount: 1n }, note: "x" }), "BAD_REQUEST");
    const before = await balance(a.id);
    expect(await col().disputes.decide({ id: d.id, outcome: "rejected", note: "Meter tested correct" })).toMatchObject({ status: "closed", dispute: { status: "closed", outcome: "rejected" } });
    expect(await balance(a.id)).toBe(before);
    expect(await reasonsOf(a.id)).not.toContain("open_dispute");
    expect(await kinds(d.id)).toEqual(["opened", "closed"]);
  });

  it("returns the case to open when the approvers reject the rebate, and a new proposal can be made", async () => {
    const { a, d } = await newCase();
    const first = await col().disputes.decide(proposal(d.id));
    await env.as(accountant).approvals.reject({ id: first.approvalId!, note: "Too generous" });
    await drain();
    expect(await col().disputes.get({ id: d.id })).toMatchObject({ status: "open", rebateAmount: null, approvalId: null });
    expect(await failures(d.id)).toEqual([]);
    const second = await col().disputes.decide(proposal(d.id, { rebate: { kind: "percent", bp: 1000 } }));
    expect(second.approvalId).not.toBe(first.approvalId);
    expect(await balance(a.id)).toBeGreaterThan(0n);
  });

  it("refuses a rebate over the caps, over the bill, or without a reason", async () => {
    const { doc, d } = await newCase();
    await setSetting("collections.disputes", disputesSchema.parse({ rebate: { maxPercentBp: 5000, maxAmount: "1000" } }));
    await expectCode(col().disputes.decide(proposal(d.id, { rebate: { kind: "percent", bp: 6000 } })), "BAD_REQUEST", /at most 50%/);
    await expectCode(col().disputes.decide(proposal(d.id, { rebate: { kind: "amount", amount: 1_001n } })), "BAD_REQUEST", /at most 1000/);
    await setSetting("collections.disputes", disputesSchema.parse({}));
    await expectCode(col().disputes.decide(proposal(d.id, { rebate: { kind: "amount", amount: doc.total + 1n } })), "BAD_REQUEST", /more than/);
    await expectCode(col().disputes.decide(proposal(d.id, { reasonCode: undefined })), "BAD_REQUEST", /reason/);
    await expectCode(col().disputes.decide(proposal(d.id, { outcome: "upheld", basis: { linePosition: 99 } })), "BAD_REQUEST", /no such line/);
    expect(await col().disputes.decide(proposal(d.id, { outcome: "upheld", rebate: undefined, basis: { linePosition: 0 } }))).toMatchObject({ status: "pending_approval" });
  });

  it("keeps an approved rebate that cannot be posted as a visible exception, and posts it on retry", async () => {
    const { a, d } = await newCase();
    const decided = await col().disputes.decide(proposal(d.id));
    // The invoice type the credit note is numbered under does not exist: the posting fails after the final approval.
    await setSetting("collections.disputes", disputesSchema.parse({ rebate: { invoiceTypeCode: "NO_SUCH_TYPE" } }));
    await approveBoth(decided.approvalId!);
    expect(await col().disputes.get({ id: d.id })).toMatchObject({ status: "approved", creditDocumentId: null });
    const failed = await failures(d.id);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ dedupe_key: `dispute_rebate:${d.id}`, owner_user_id: env.members.admin.userId });
    expect(await env.admin.billing.documents.list({ accountId: a.id, kind: "credit_note" })).toEqual([]);
    expect(await reasonsOf(a.id)).toContain("open_dispute");
    expect(await kinds(d.id)).toContain("rebate_failed");
    await expectCode(col().disputes.cancel({ id: d.id, note: "no" }), "PRECONDITION_FAILED");

    expect(await col().disputes.retryRebate({ id: d.id })).toMatchObject({ posted: false });
    await setSetting("collections.disputes", disputesSchema.parse({}));
    expect(await col().disputes.retryRebate({ id: d.id })).toMatchObject({ posted: true });
    expect(await col().disputes.get({ id: d.id })).toMatchObject({ status: "closed" });
    expect(await failures(d.id)).toEqual([]);
    expect(await env.admin.billing.documents.list({ accountId: a.id, kind: "credit_note" })).toHaveLength(1);
  });

  it("fails visibly when the bill was voided before the last approval", async () => {
    const { a, doc, d } = await newCase();
    const decided = await col().disputes.decide(proposal(d.id));
    await env.admin.billing.documents.void({ idempotencyKey: env.key(), documentId: doc.id, reason: "Issued in error" });
    await approveBoth(decided.approvalId!);
    expect((await col().disputes.get({ id: d.id })).status).toBe("approved");
    expect(await failures(d.id)).toHaveLength(1);
    expect(await env.admin.billing.documents.list({ accountId: a.id, kind: "credit_note" })).toEqual([]);
  });
});

describe("inspection through Work Orders (D-04, W-03)", () => {
  beforeEach(async () => {
    await setEntitlements(env.t.app, env.orgA, [...BASE, "work-orders"]);
  });

  it("raises a dispute_inspection job, holds the decision until the finding arrives, and records it once", async () => {
    const { d } = await newCase();
    const job = await col().disputes.requestInspection({ id: d.id, assigneeId: tech.userId });
    expect(job).toMatchObject({ replayed: false });
    expect(await col().disputes.requestInspection({ id: d.id, assigneeId: tech.userId })).toMatchObject({ replayed: true, workOrderId: job.workOrderId });
    expect(await env.as(tech).workOrders.byId({ id: job.workOrderId })).toMatchObject({ kind: "dispute_inspection" });
    expect(await col().disputes.get({ id: d.id })).toMatchObject({ workOrderId: job.workOrderId, inspectionPending: true });
    await expectCode(col().disputes.decide(proposal(d.id)), "PRECONDITION_FAILED", /inspection/);

    await env.t.admin.execute(
      sql`insert into kernel.file (id, organization_id, subject_kind, subject_id, file_name, storage_key, mime_type, size_bytes, status, uploaded_by_user_id) values (${randomUUID()}, ${env.orgA}, 'work_order', ${job.workOrderId}, 'p.jpg', ${`${env.orgA}/${randomUUID()}`}, 'image/jpeg', 1000, 'uploaded', ${tech.userId})`,
    );
    const submitted = await env.as(tech).workOrders.transition({
      eventId: randomUUID(),
      workOrderId: job.workOrderId,
      action: { type: "submit", outcome: "done", capture: { finding: "Meter is faulty; reads 30% fast", meterCondition: "faulty" } },
      position: { latitude: -1.2, longitude: 36.9 },
    });
    expect(submitted.outcome).toBe("applied");
    await drain();
    expect((await col().disputes.get({ id: d.id })).inspectionPending).toBe(true);
    await env.as(supervisor).workOrders.review({ eventId: randomUUID(), workOrderId: job.workOrderId, decision: "approve" });
    await drain();

    const after = await col().disputes.get({ id: d.id });
    expect(after.inspectionPending).toBe(false);
    const found = after.events.filter((e) => e.kind === "finding_recorded");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ source: "system", data: { source: "work_order", workOrderId: job.workOrderId, finding: "Meter is faulty; reads 30% fast", meterCondition: "faulty" } });
    // A replay of the completion changes nothing and raises nothing.
    for (const c of consumers.filter((c) => c.name.startsWith("collections."))) await replayEvents(env.t.app, c, { organizationId: env.orgA });
    expect((await kinds(d.id)).filter((k) => k === "finding_recorded")).toHaveLength(1);
    expect(await failures(d.id)).toEqual([]);
    expect(await col().disputes.decide({ id: d.id, outcome: "rejected", note: "Finding does not support it" })).toMatchObject({ status: "closed" });
  });

  it("lets the case ask again when its inspection job is cancelled, and the office can record the finding instead", async () => {
    const { d } = await newCase();
    const job = await col().disputes.requestInspection({ id: d.id });
    await env.as(supervisor).workOrders.cancel({ id: job.workOrderId });
    await drain();
    const after = await col().disputes.get({ id: d.id });
    expect(after).toMatchObject({ workOrderId: null, inspectionPending: false });
    expect(after.events.at(-1)).toMatchObject({ kind: "noted" });
    const second = await col().disputes.requestInspection({ id: d.id });
    expect(second.workOrderId).not.toBe(job.workOrderId);
    // The office records the finding while the job is out: that ends the wait.
    await col().disputes.recordFinding({ id: d.id, finding: "Checked at the office with the reader's photo" });
    expect((await col().disputes.get({ id: d.id })).inspectionPending).toBe(false);
  });
});
