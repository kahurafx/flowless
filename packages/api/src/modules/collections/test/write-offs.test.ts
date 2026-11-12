import { withTenant } from "@flowless/db";
import { addDays, todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { systemEnv } from "../../../kernel/action-env";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { drainOutbox } from "../../../kernel/events";
import { addMember } from "../../../test-support";
import { consumers } from "../../../wiring";
// No product path posts a penalty charge yet, so the test posts one with the ledger writer directly.
// eslint-disable-next-line flowless/module-boundaries
import { postDraft } from "../../billing/post";
import { rulesSchema, rulesSetting } from "..";
import { expectCode, setupCollectionsEnv, type CollectionsEnv } from "./test-support";

/*
 * Phase 10 N7: write-off and penalty waiver by reason code and approval (D-05) and debtor ageing (D-06) on a private
 * database. Approvals are decided through the real K-05 procedures; their outcome reaches Collections by draining the
 * outbox, which posts the credit through Billing.
 */

let env: CollectionsEnv;
const today = todayIn("Africa/Nairobi");
const BASE = ["accounts", "tariffs", "billing", "collections"] as const;
const col = () => env.admin.collections;
const drain = () => drainOutbox(env.t.app, consumers);

async function setSetting(key: string, value: unknown) {
  const current = (await env.admin.config.list()).find((s) => s.key === key)!;
  await env.admin.config.set({ key, value, expectedVersion: current.version });
}
const policy = (levels: { label: string; permission: string; minAmount?: string }[]) => ({ levels, slaHours: 48 });

beforeAll(async () => {
  env = await setupCollectionsEnv();
});
afterAll(() => env?.t.stop());
beforeEach(async () => {
  await setEntitlements(env.t.app, env.orgA, [...BASE]);
  await setSetting("approvals.collections.write_off", policy([{ label: "Accountant", permission: "billing:approve" }]));
  await setSetting("approvals.collections.penalty_waiver", policy([{ label: "Accountant", permission: "billing:approve" }]));
});

/** An active account with one bill; returns the account id and what it owes. */
async function debtor() {
  const a = await env.account();
  await env.bill(a.id);
  const { balance } = await col().writeOffs.position({ accountId: a.id });
  return { id: a.id, balance };
}
const ask = (accountId: string, amount: bigint, over: Record<string, unknown> = {}) =>
  env.collector().collections.writeOffs.request({ id: randomUUID(), kind: "write_off", accountId, amount, reasonCode: "UNCOLLECTABLE", note: "Customer cannot be found", ...over } as never);
const ledger = (query: ReturnType<typeof sql>) => env.rows<Record<string, string>>(query);

/** A penalty charge on the account: a debit note whose line carries the penalty charge type (no product path posts one yet). */
async function penalty(accountId: string, amount: bigint) {
  const [type] = await env.rows<{ invoice_type_id: string }>(sql`select invoice_type_id from billing.document where account_id = ${accountId} limit 1`);
  return withTenant(env.t.app, env.orgA, (tx) =>
    postDraft(systemEnv(tx, env.orgA), {
      kind: "debit_note",
      entryType: "adjustment",
      invoiceTypeId: type!.invoice_type_id,
      accountId,
      currency: "KES",
      lines: [{ lineType: "adjustment", description: "Late payment penalty", amount, chargeType: "penalty", calculation: { code: null } }],
      issuedOn: today,
      dueOn: today,
      idempotencyKey: `penalty-${randomUUID()}`,
    }),
  );
}

describe("write-off by reason code and approval (D-05)", () => {
  it("posts a write-off credit once the approval lands, and again delivering the outcome posts nothing more", async () => {
    const d = await debtor();
    const r = await ask(d.id, d.balance);
    expect(r).toMatchObject({ status: "pending", replayed: false, kind: "write_off", amount: d.balance });
    // The collector cannot decide a request, and the requester's own approval is refused.
    await expectCode(env.collector().approvals.approve({ id: r.approvalId }), "FORBIDDEN");
    await env.manager().approvals.approve({ id: r.approvalId });
    await drain();
    await drain();

    const got = await col().writeOffs.get({ id: r.id });
    expect(got).toMatchObject({ status: "posted", postedAmount: d.balance });
    expect(got.events.map((e) => e.kind)).toEqual(["requested", "approved", "posted"]);
    expect((await col().writeOffs.position({ accountId: d.id })).balance).toBe(0n);

    const docs = await ledger(sql`select d.kind, d.total::text, d.related_document_id, t.entry_type, e.ledger_account from billing.document d join billing.ledger_transaction t on t.document_id = d.id join billing.ledger_entry e on e.transaction_id = t.id where d.account_id = ${d.id} and d.kind = 'credit_note' and e.side = 'debit'`);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ entry_type: "write_off", ledger_account: "write_off_expense", total: `-${d.balance}` });
    expect(docs[0]!.related_document_id).not.toBeNull();
    // The audit trail and the event exist.
    expect((await ledger(sql`select 1 from kernel.audit_log where action = 'collections.write_off_post' and subject_id = ${d.id}`)).length).toBe(1);
    expect((await ledger(sql`select 1 from kernel.outbox_event where type = 'collections.write_off_posted'`)).length).toBeGreaterThanOrEqual(1);
  });

  it("repeating the request with the same id is a replay; the same id for another request is refused", async () => {
    const d = await debtor();
    const id = randomUUID();
    const first = await ask(d.id, 1000n, { id });
    const again = await ask(d.id, 1000n, { id });
    expect(again).toMatchObject({ replayed: true, id: first.id, approvalId: first.approvalId });
    await expectCode(ask(d.id, 2000n, { id }), "CONFLICT");
    // One pending request per kind and account.
    await expectCode(ask(d.id, 1000n), "CONFLICT", /waiting for approval/);
  });

  it("checks the reason code, the kind it serves, its limit and the amount against what is owed", async () => {
    const d = await debtor();
    await expectCode(ask(d.id, 100n, { reasonCode: "NOPE" }), "BAD_REQUEST", /reason/);
    await expectCode(ask(d.id, 100n, { reasonCode: "HARDSHIP" }), "BAD_REQUEST", /reason/);
    await expectCode(ask(d.id, d.balance + 1n), "BAD_REQUEST", /more than the balance/);
    const current = (await env.admin.config.list()).find((s) => s.key === "collections.writeOff")!;
    const reasons = (current.value as { reasons: Record<string, unknown>[] }).reasons.map((r) => (r.code === "ABSCONDED" ? { ...r, maxAmount: "500" } : r));
    await env.admin.config.set({ key: "collections.writeOff", value: { reasons }, expectedVersion: current.version });
    await expectCode(ask(d.id, 501n, { reasonCode: "ABSCONDED" }), "BAD_REQUEST", /at most 500/);
    expect((await col().writeOffs.reasons({ kind: "penalty_waiver" })).map((r) => r.code)).toContain("HARDSHIP");
    expect((await col().writeOffs.reasons({ kind: "write_off" })).map((r) => r.code)).not.toContain("HARDSHIP");
  });

  it("follows the approval levels by amount: a large request needs a second person", async () => {
    await setSetting("approvals.collections.write_off", policy([{ label: "Accountant", permission: "billing:approve" }, { label: "Manager", permission: "collections:write_off", minAmount: "50000" }]));
    const d = await debtor();
    const small = await ask(d.id, 40_000n);
    await env.manager().approvals.approve({ id: small.approvalId });
    await drain();
    expect((await col().writeOffs.get({ id: small.id })).status).toBe("posted");

    const big = await ask(d.id, 50_000n, { note: "Large" });
    await env.manager().approvals.approve({ id: big.approvalId });
    await drain();
    expect((await col().writeOffs.get({ id: big.id })).status).toBe("pending");
    await expectCode(env.manager().approvals.approve({ id: big.approvalId }), "FORBIDDEN", /already approved/);
    await env.admin.approvals.approve({ id: big.approvalId });
    await drain();
    expect(await col().writeOffs.get({ id: big.id })).toMatchObject({ status: "posted", postedAmount: 50_000n });
    expect((await col().writeOffs.position({ accountId: d.id })).balance).toBe(d.balance - 90_000n);
  });

  it("a rejected request posts nothing", async () => {
    const d = await debtor();
    const r = await ask(d.id, 5000n);
    await env.manager().approvals.reject({ id: r.approvalId, note: "No" });
    await drain();
    expect((await col().writeOffs.get({ id: r.id })).status).toBe("rejected");
    expect((await col().writeOffs.position({ accountId: d.id })).balance).toBe(d.balance);
  });

  it("an approved request that cannot be posted is a visible exception with an owner, and a retry posts it", async () => {
    const d = await debtor();
    const r = await ask(d.id, 5000n, { note: "boom" });
    await env.t.admin.execute(sql`alter table billing.document add constraint boom_test check (note is distinct from 'boom')`);
    try {
      await env.manager().approvals.approve({ id: r.approvalId });
      await drain();
      const failed = await col().writeOffs.get({ id: r.id });
      expect(failed.status).toBe("approved");
      expect(failed.lastFailure).toBeTruthy();
      const open = await env.rows<{ owner_user_id: string; status: string; raised_at: string }>(sql`select owner_user_id, status, raised_at from kernel.exception where type = 'WRITE_OFF_NOT_POSTED' and dedupe_key = ${`write_off:${r.id}`}`);
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ owner_user_id: env.members.collector.userId, status: "open" });
      expect((await col().writeOffs.position({ accountId: d.id })).balance).toBe(d.balance);
    } finally {
      await env.t.admin.execute(sql`alter table billing.document drop constraint boom_test`);
    }
    expect(await col().writeOffs.retryPost({ id: r.id })).toMatchObject({ outcome: "posted" });
    expect(await col().writeOffs.retryPost({ id: r.id })).toMatchObject({ outcome: "already_posted" });
    expect(await col().writeOffs.get({ id: r.id })).toMatchObject({ status: "posted", postedAmount: 5000n });
    const [ex] = await env.rows<{ status: string }>(sql`select status from kernel.exception where dedupe_key = ${`write_off:${r.id}`}`);
    expect(ex!.status).toBe("resolved");
  });

  it("posts only what is still owing if the customer paid meanwhile", async () => {
    const d = await debtor();
    const r = await ask(d.id, d.balance);
    await withTenant(env.t.app, env.orgA, (tx) => import("../../billing").then((b) => b.postPayment(tx, env.orgA, { accountId: d.id, amount: d.balance - 1000n, currency: "KES", paymentEventId: randomUUID(), receivedOn: today, reference: "PAY-1" })));
    await env.manager().approvals.approve({ id: r.approvalId });
    await drain();
    expect(await col().writeOffs.get({ id: r.id })).toMatchObject({ status: "posted", postedAmount: 1000n });
    expect((await col().writeOffs.position({ accountId: d.id })).balance).toBe(0n);
  });

  it("is noted on the collector task it came from, and the task must belong to the account", async () => {
    await env.admin.config.set({ key: rulesSetting.key, value: rulesSchema.parse({ enabled: true, stages: [{ key: "visit", name: "visit", action: "collector_task", minDaysOverdue: 1 }] }), expectedVersion: (await env.admin.config.list()).find((s) => s.key === rulesSetting.key)!.version });
    const d = await debtor();
    const other = await debtor();
    await col().runs.evaluate({ asOf: addDays(today, 5) });
    const [task] = await col().tasks.list({ accountId: d.id, limit: 5, offset: 0 });
    const [otherTask] = await col().tasks.list({ accountId: other.id, limit: 5, offset: 0 });
    await expectCode(ask(d.id, 100n, { taskId: otherTask!.id }), "BAD_REQUEST", /another account/);
    const r = await ask(d.id, 100n, { taskId: task!.id });
    expect(r.taskId).toBe(task!.id);
    const detail = await col().tasks.get({ id: task!.id });
    expect(detail.events.some((e) => /Write-off requested \(UNCOLLECTABLE\)/.test(e.note ?? ""))).toBe(true);
  });

  it("serves as the approval a termination cites, and Accounts' own write-off still works", async () => {
    const d = await debtor();
    await env.admin.billing.invoices.issueFinal({ accountId: d.id, categoryId: env.categoryId, invoiceTypeId: (await env.rows<{ invoice_type_id: string }>(sql`select invoice_type_id from billing.document where account_id = ${d.id} limit 1`))[0]!.invoice_type_id, period: "2025-03", dial: 120, readings: [{ period: "2025-02", kind: "actual", dial: 110 }], eventKey: `final-${randomUUID()}` } as never);
    const owing = (await col().writeOffs.position({ accountId: d.id })).balance;
    await expectCode(env.admin.accounts.terminate({ accountId: d.id, reason: "Left" }), "PRECONDITION_FAILED", /not settled/);
    const r = await ask(d.id, owing);
    await env.manager().approvals.approve({ id: r.approvalId });
    // Approved and not yet posted (the outbox has not been delivered): the approval already covers the termination.
    const done = await env.admin.accounts.terminate({ accountId: d.id, reason: "Left", approvalId: r.approvalId });
    expect(done.account).toMatchObject({ commercialStatus: "TERMINATED" });
    await drain();
    expect((await col().writeOffs.get({ id: r.id })).status).toBe("posted");

    // Another account cannot cite it.
    const e = await debtor();
    await env.admin.billing.invoices.issueFinal({ accountId: e.id, categoryId: env.categoryId, invoiceTypeId: (await env.rows<{ invoice_type_id: string }>(sql`select invoice_type_id from billing.document where account_id = ${e.id} limit 1`))[0]!.invoice_type_id, period: "2025-03", dial: 120, readings: [{ period: "2025-02", kind: "actual", dial: 110 }], eventKey: `final-${randomUUID()}` } as never);
    await expectCode(env.admin.accounts.terminate({ accountId: e.id, reason: "Left", approvalId: r.approvalId }), "PRECONDITION_FAILED", /not a write-off of this account/);
  });

  it("is not available without the Collections licence", async () => {
    const d = await debtor();
    await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "billing"]);
    await expectCode(ask(d.id, 100n), "NOT_FOUND");
    await expectCode(env.admin.collections.ageing.report({}), "NOT_FOUND");
  });
});

describe("penalty waiver (D-05)", () => {
  it("credits penalty charges only, never more than they are, and leaves the bill alone", async () => {
    const d = await debtor();
    await penalty(d.id, 7500n);
    expect(await col().writeOffs.position({ accountId: d.id })).toEqual({ balance: d.balance + 7500n, waivablePenalty: 7500n });
    await expectCode(ask(d.id, 7501n, { kind: "penalty_waiver", reasonCode: "HARDSHIP" }), "BAD_REQUEST", /more than the penalty/);
    await expectCode(ask(d.id, 100n, { kind: "penalty_waiver", reasonCode: "UNCOLLECTABLE" }), "BAD_REQUEST", /reason/);

    const r = await ask(d.id, 5000n, { kind: "penalty_waiver", reasonCode: "HARDSHIP" });
    await env.manager().approvals.approve({ id: r.approvalId });
    await drain();
    expect(await col().writeOffs.get({ id: r.id })).toMatchObject({ status: "posted", postedAmount: 5000n });
    expect(await col().writeOffs.position({ accountId: d.id })).toEqual({ balance: d.balance + 2500n, waivablePenalty: 2500n });

    const lines = await ledger(sql`select t.entry_type, e.ledger_account, e.side, e.charge_type, e.amount::text from billing.document n join billing.ledger_transaction t on t.document_id = n.id join billing.ledger_entry e on e.transaction_id = t.id where n.account_id = ${d.id} and n.kind = 'credit_note' order by e.line_no`);
    expect(lines).toEqual([
      { entry_type: "credit", ledger_account: "receivable", side: "credit", charge_type: "penalty", amount: "5000" },
      { entry_type: "credit", ledger_account: "revenue", side: "debit", charge_type: "penalty", amount: "5000" },
    ]);
    // A second waiver cannot take what was waived again.
    await expectCode(ask(d.id, 2501n, { kind: "penalty_waiver", reasonCode: "HARDSHIP" }), "BAD_REQUEST", /more than the penalty/);
  });
});

describe("debtor ageing (D-06)", () => {
  it("places the balance in buckets by days past due and groups by zone, category and collector", async () => {
    const d = await debtor();
    const { rows: earlier } = await col().ageing.report({ asOf: addDays(today, 45), groupBy: ["zone", "category", "collector"] });
    const mine = earlier.find((r) => r.zoneName === "Zone 1");
    expect(mine).toBeDefined();
    const report = await col().ageing.report({ asOf: addDays(today, 45), groupBy: ["zone"] });
    expect(report.buckets.map((b) => b.label)).toEqual(["Current", "1-30", "31-60", "61-90", "90+"]);
    expect(report.totals.total).toBe(report.totals.amounts.reduce((s, x) => s + x, 0n));
    expect(report.totals.amounts[2]).toBeGreaterThanOrEqual(d.balance);
    const now = await col().ageing.report({ groupBy: [] });
    expect(now.rows).toHaveLength(1);
    expect(now.totals.amounts[0]).toBeGreaterThanOrEqual(d.balance);
    expect(report.includesImported).toBe(false);
    // A write-off lowers the ageing (the credit note cites the bill).
    const before = report.totals.total;
    const r = await ask(d.id, d.balance);
    await env.manager().approvals.approve({ id: r.approvalId });
    await drain();
    expect((await col().ageing.report({ asOf: addDays(today, 45), groupBy: ["zone"] })).totals.total).toBe(before - d.balance);
  });

  it("uses the collector of the account's open task, and exports CSV", async () => {
    await env.admin.config.set({ key: rulesSetting.key, value: rulesSchema.parse({ enabled: true, stages: [{ key: "visit", name: "visit", action: "collector_task", minDaysOverdue: 1 }] }), expectedVersion: (await env.admin.config.list()).find((s) => s.key === rulesSetting.key)!.version });
    const d = await debtor();
    await col().runs.evaluate({ asOf: addDays(today, 5) });
    const [task] = await col().tasks.list({ accountId: d.id, limit: 5, offset: 0 });
    await col().tasks.assign({ id: task!.id, assigneeUserId: env.members.collector.userId });
    const report = await col().ageing.report({ asOf: addDays(today, 5), groupBy: ["collector"] });
    expect(report.rows.find((r) => r.collectorUserId === env.members.collector.userId)?.total).toBeGreaterThanOrEqual(d.balance);
    const csv = await col().ageing.export({ asOf: addDays(today, 5), groupBy: ["zone", "collector"] });
    expect(csv.filename).toBe(`debtor-ageing-${addDays(today, 5)}.csv`);
    const lines = csv.csv.split("\r\n");
    expect(lines[0]).toBe("Zone,Category,Collector,Accounts,Current,1-30,31-60,61-90,90+,Total,Imported (not in buckets)");
    expect(lines[lines.length - 1]).toMatch(/^Total,/);
  });

  it("changes the buckets by setting", async () => {
    await debtor();
    await setSetting("collections.ageing", { upperDays: [0, 15] });
    const report = await col().ageing.report({ asOf: addDays(today, 20), groupBy: [] });
    expect(report.buckets.map((b) => b.label)).toEqual(["Current", "1-15", "15+"]);
    await setSetting("collections.ageing", { upperDays: [0, 30, 60, 90] });
  });

  it("shows a limited member only the accounts they may see (K-03), for ageing and requests", async () => {
    const other = (await env.admin.hierarchy.createArea({ level: "zone", code: "Z2", name: "Zone 2", parentId: env.schemeId })).id;
    const inside = await env.account();
    const outside = await env.account({ zoneId: other });
    await env.bill(inside.id);
    await env.bill(outside.id);
    const limited = await addMember(env.t, env.orgA, "collector");
    await env.admin.access.setScope({ userId: limited.userId, areaIds: [env.zone], routeIds: [] });
    const caller = env.as(limited);
    const all = await env.admin.collections.ageing.report({ groupBy: ["zone"] });
    const scoped = await caller.collections.ageing.report({ groupBy: ["zone"] });
    expect(scoped.rows.map((r) => r.zoneName)).toEqual(["Zone 1"]);
    expect(all.rows.map((r) => r.zoneName)).toContain("Zone 2");
    await expectCode(caller.collections.writeOffs.request({ id: randomUUID(), kind: "write_off", accountId: outside.id, amount: 100n, reasonCode: "UNCOLLECTABLE", note: "x" }), "NOT_FOUND");
    await expectCode(caller.collections.writeOffs.position({ accountId: outside.id }), "NOT_FOUND");
    const list = await caller.collections.writeOffs.list({});
    expect(list.every((r) => r.accountId !== outside.id)).toBe(true);
  });
});
