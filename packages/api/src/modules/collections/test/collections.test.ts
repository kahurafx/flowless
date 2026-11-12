import { withTenant } from "@flowless/db";
import { addDays, todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { systemEnv } from "../../../kernel/action-env";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { runJobs } from "../../../kernel/jobs";
import { jobs } from "../../../wiring";
import { claimPayment } from "../../payments";
import { postPayment, reversePayment } from "../../billing";
import { checkCommitments, includeImportedSetting, registerOpenDisputeAccounts, rulesSchema, rulesSetting, scheduleCollections } from "..";
import { expectCode, setupCollectionsEnv, type CollectionsEnv } from "./test-support";

/*
 * Phase 10 N4: Collections rules, tasks and commitments (D-01, D-02) on a private database. Arrears are real
 * Billing documents issued today and due today, so "N days overdue" is evaluating as of today + N.
 */

let env: CollectionsEnv;
const today = todayIn("Africa/Nairobi");
const BASE = ["accounts", "tariffs", "billing", "collections"] as const;
const col = () => env.admin.collections;

const stage = (key: string, action: string, minDaysOverdue: number, over: Record<string, unknown> = {}) => ({ key, name: key, action, minDaysOverdue, ...over });
const DEFAULT_STAGES = [stage("reminder", "reminder", 7), stage("final_notice", "final_notice", 21), stage("visit", "collector_task", 30), stage("disconnection", "disconnection_list", 45)];

async function setSetting(key: string, value: unknown) {
  const current = (await env.admin.config.list()).find((s) => s.key === key)!;
  await env.admin.config.set({ key, value, expectedVersion: current.version });
}
const setRules = (stages: unknown[] = DEFAULT_STAGES, enabled = true) => setSetting(rulesSetting.key, rulesSchema.parse({ enabled, stages }));

const evalAt = (days: number, dryRun = false) => (dryRun ? col().runs.preview({ asOf: addDays(today, days) }) : col().runs.evaluate({ asOf: addDays(today, days) }));
const tasksOf = (accountId: string) => col().tasks.list({ accountId, limit: 50, offset: 0 });
const pay = async (accountId: string, amount: bigint, receivedOn = today) => {
  const paymentEventId = randomUUID();
  await withTenant(env.t.app, env.orgA, (tx) => postPayment(tx, env.orgA, { accountId, amount, currency: "KES", paymentEventId, receivedOn, reference: `PAY-${randomUUID().slice(0, 6)}` }));
  return { paymentEventId };
};

beforeAll(async () => {
  env = await setupCollectionsEnv();
});
afterAll(() => env?.t.stop());
beforeEach(async () => {
  await setEntitlements(env.t.app, env.orgA, [...BASE]);
  await setRules();
});
afterEach(() => registerOpenDisputeAccounts(null));

describe("the evaluation run raises one task per account and stage (D-01)", () => {
  it("raises the highest stage reached, keeps it open on a second run and holds a notice when Communications is off", async () => {
    const a = await env.account({ phone: "254712345678" });
    await env.bill(a.id);
    expect(await tasksOf(a.id)).toEqual([]);
    // Day 3: nothing yet. Day 10: the reminder.
    await evalAt(3);
    expect(await tasksOf(a.id)).toEqual([]);
    const first = await evalAt(10);
    expect(first.hits.find((h) => h.accountId === a.id)).toMatchObject({ stageKey: "reminder", disposition: "create", daysOverdue: 10 });
    const [task] = await tasksOf(a.id);
    expect(task).toMatchObject({ action: "reminder", status: "open", stageKey: "reminder", accountNumber: a.number });
    // Communications is not licensed, so the SMS was held: the task stays open with a note for the office.
    const detail = await col().tasks.get({ id: task!.id });
    expect(detail.events.map((e) => e.kind)).toEqual(["created", "noted"]);
    expect(detail.events[1]!.note).toMatch(/another way/);
    // A second run changes nothing.
    const second = await evalAt(10);
    expect(second.hits.find((h) => h.accountId === a.id)?.disposition).toBe("open");
    expect(await tasksOf(a.id)).toHaveLength(1);
    // Reaching the final notice supersedes the open reminder and raises the new stage.
    await evalAt(25);
    const all = await tasksOf(a.id);
    expect(all.map((t) => [t.stageKey, t.status]).sort()).toEqual([["final_notice", "open"], ["reminder", "cancelled"]]);
    const reminder = all.find((t) => t.stageKey === "reminder")!;
    expect((await col().tasks.get({ id: reminder.id })).events.at(-1)).toMatchObject({ kind: "cancelled", outcome: "superseded" });
    const audit = await env.rows<{ n: number }>(sql`select count(*)::int as n from kernel.audit_log where organization_id = ${env.orgA} and action = 'collections.task_create' and subject_id = ${reminder.id}`);
    expect(audit[0]!.n).toBe(1);
  });

  it("sends the notice through notify() and completes the task while Communications is licensed", async () => {
    await setEntitlements(env.t.app, env.orgA, [...BASE, "communications"]);
    const a = await env.account({ phone: "254712345679" });
    await env.bill(a.id);
    await evalAt(10);
    const [task] = await tasksOf(a.id);
    expect(task).toMatchObject({ status: "done" });
    expect((await col().tasks.get({ id: task!.id })).events.at(-1)).toMatchObject({ kind: "completed", outcome: "no_action" });
    const asked = await env.rows<{ payload: { template: string; dedupeKey: string; to: { phone: string } } }>(
      sql`select payload from kernel.outbox_event where organization_id = ${env.orgA} and type = 'notification.requested' and payload->>'dedupeKey' = ${`collections:${task!.id}`}`,
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]!.payload).toMatchObject({ template: "collections.reminder", to: { phone: "254712345679" } });
    // Within the repeat period a second run sends nothing more.
    await evalAt(11);
    expect(await tasksOf(a.id)).toHaveLength(1);
  });

  it("writes nothing on a preview", async () => {
    const a = await env.account();
    await env.bill(a.id);
    const before = await env.rows<{ n: number }>(sql`select (select count(*) from collections.collection_task)::int + (select count(*) from collections.collection_run)::int as n`);
    const preview = await evalAt(50, true);
    expect(preview).toMatchObject({ dryRun: true, runId: null });
    expect(preview.hits.find((h) => h.accountId === a.id)).toMatchObject({ stageKey: "disconnection", disposition: "create" });
    const after = await env.rows<{ n: number }>(sql`select (select count(*) from collections.collection_task)::int + (select count(*) from collections.collection_run)::int as n`);
    expect(after).toEqual(before);
  });

  it("applies the minimum balance and a category-limited stage", async () => {
    const a = await env.account();
    const doc = await env.bill(a.id);
    await setRules([stage("big", "collector_task", 5, { minBalance: (doc.total + 1n).toString() })]);
    await evalAt(10);
    expect(await tasksOf(a.id)).toEqual([]);
    await setRules([stage("other", "collector_task", 5, { categoryIds: [randomUUID()] }), stage("mine", "collector_task", 5, { categoryIds: [env.categoryId] })]);
    await evalAt(10);
    expect((await tasksOf(a.id)).map((t) => t.stageKey)).toEqual(["mine"]);
  });

  it("closes a task when the arrears clear and starts a new episode without delay", async () => {
    await setRules([stage("visit", "collector_task", 30, { repeatAfterDays: 100 })]);
    const a = await env.account();
    const doc = await env.bill(a.id);
    await evalAt(35);
    const [task] = await tasksOf(a.id);
    expect(task!.status).toBe("open");
    await pay(a.id, doc.total);
    const run = await evalAt(35);
    expect(run.cleared).toBeGreaterThanOrEqual(1);
    const closed = await col().tasks.get({ id: task!.id });
    expect(closed).toMatchObject({ status: "cancelled" });
    expect(closed.events.at(-1)).toMatchObject({ kind: "cancelled", outcome: "cleared" });
    // New arrears: a new task at once (clearing is not a collector's decision, so no repeat-after wait).
    await env.bill(a.id, "2025-03", { reading: { dial: 125 }, readings: [{ period: "2025-02", kind: "actual", dial: 110 }] });
    await evalAt(35);
    expect((await tasksOf(a.id)).filter((t) => t.status === "open")).toHaveLength(1);
  });
});

describe("collector tasks (D-01)", () => {
  beforeEach(() => setRules([stage("visit", "collector_task", 30, { repeatAfterDays: 100 })]));

  it("is assigned to a member, worked, noted and completed, step by step in an append-only log; the repeat-after rule holds", async () => {
    const a = await env.account();
    await env.bill(a.id);
    await evalAt(35);
    const [task] = await tasksOf(a.id);
    const id = task!.id;
    await expectCode(col().tasks.assign({ id, assigneeUserId: randomUUID() }), "BAD_REQUEST", /member/);
    const assigned = await col().tasks.assign({ id, assigneeUserId: env.members.collector.userId });
    expect(assigned.assigneeUserId).toBe(env.members.collector.userId);
    // The collector (manage permission) works it. A replayed step with the same id changes nothing.
    const eventId = randomUUID();
    await env.collector().collections.tasks.start({ id, eventId });
    await env.collector().collections.tasks.start({ id, eventId });
    await expectCode(env.collector().collections.tasks.start({ id }), "PRECONDITION_FAILED", /already started/);
    await env.collector().collections.tasks.note({ id, note: "Phoned, no answer" });
    await expectCode(env.collector().collections.tasks.complete({ id, outcome: "cleared" as never }), "BAD_REQUEST");
    const done = await env.collector().collections.tasks.complete({ id, outcome: "unreachable", note: "Gate locked" });
    expect(done).toMatchObject({ status: "done" });
    const detail = await col().tasks.get({ id });
    expect(detail.events.map((e) => e.kind)).toEqual(["created", "assigned", "started", "noted", "completed"]);
    expect(detail.events.at(-1)).toMatchObject({ outcome: "unreachable", note: "Gate locked", actorUserId: env.members.collector.userId });
    expect(detail.closedAt).not.toBeNull();
    await expectCode(col().tasks.note({ id, note: "late" }), "PRECONDITION_FAILED");
    // The task row is what the log says (checked by the database too).
    const [row] = await env.rows<{ status: string; assignee_user_id: string }>(sql`select status, assignee_user_id from collections.collection_task where id = ${id}`);
    expect(row).toMatchObject({ status: "done", assignee_user_id: env.members.collector.userId });
    // Closed by a person: no new task within the repeat period, one after it.
    expect((await evalAt(35)).hits.find((h) => h.accountId === a.id)?.disposition).toBe("wait");
    expect(await tasksOf(a.id)).toHaveLength(1);
    expect((await evalAt(140)).hits.find((h) => h.accountId === a.id)?.disposition).toBe("create");
    expect((await tasksOf(a.id)).filter((t) => t.status === "open")).toHaveLength(1);
  });

  it("filters the list by assignee and status", async () => {
    const a = await env.account();
    await env.bill(a.id);
    await evalAt(35);
    const [task] = await tasksOf(a.id);
    await col().tasks.assign({ id: task!.id, assigneeUserId: env.members.collector.userId });
    const mine = await col().tasks.list({ assigneeUserId: env.members.collector.userId, open: true, limit: 50, offset: 0 });
    expect(mine.map((t) => t.id)).toContain(task!.id);
    expect((await col().tasks.list({ unassigned: true, accountId: a.id, limit: 50, offset: 0 }))).toEqual([]);
  });
});

describe("the disconnection list and its exclusions (D-02)", () => {
  async function atDisconnection() {
    const a = await env.account();
    const doc = await env.bill(a.id);
    await evalAt(50);
    const [task] = await tasksOf(a.id);
    expect(task).toMatchObject({ action: "disconnection_list", status: "open" });
    return { a, doc, task: task! };
  }
  const entry = async (accountId: string) => {
    const list = await col().disconnection.list({});
    return { eligible: list.eligible.find((e) => e.accountId === accountId), excluded: list.excluded.find((e) => e.accountId === accountId) };
  };

  it("lists an account with nothing in the way as eligible", async () => {
    const { a } = await atDisconnection();
    const found = await entry(a.id);
    expect(found.eligible).toMatchObject({ accountNumber: a.number, daysOverdue: 50 });
    expect(found.excluded).toBeUndefined();
  });

  it("never lists an account with a commitment in good standing as eligible, and says why; a default brings it back", async () => {
    const { a } = await atDisconnection();
    const commitmentId = randomUUID();
    const total = 5_000n;
    const created = await col().commitments.create({ id: commitmentId, accountId: a.id, kind: "single_promise", total, installments: [{ dueOn: addDays(today, 20), amount: total }] });
    expect(created).toMatchObject({ status: "active", goodStanding: true });
    expect(await col().commitments.kinds()).toMatchObject({ graceDays: 2, kinds: expect.arrayContaining([expect.objectContaining({ key: "single_promise" })]) });
    const found = await entry(a.id);
    expect(found.eligible).toBeUndefined();
    expect(found.excluded?.reasons).toMatchObject([{ reason: "commitment_in_good_standing", ref: commitmentId }]);
    expect((await col().exclusions.forAccounts({ accountIds: [a.id] }))[0]!.reasons).toHaveLength(1);
    // Cancelling it ends the shield.
    await expectCode(col().commitments.cancel({ id: commitmentId, note: "" }), "BAD_REQUEST");
    await col().commitments.cancel({ id: commitmentId, note: "Customer withdrew" });
    expect((await entry(a.id)).eligible).toBeDefined();
  });

  it("excludes an open dispute (the port N6 fills), a pending payment claim and works with Metering licensed", async () => {
    const { a } = await atDisconnection();
    registerOpenDisputeAccounts(async (_tx, ids) => new Map(ids.filter((i) => i === a.id).map((i) => [i, [{ disputeId: randomUUID(), reference: "DSP-1" }]])), { requires: [] });
    expect((await entry(a.id)).excluded?.reasons.map((r) => r.reason)).toEqual(["open_dispute"]);
    registerOpenDisputeAccounts(null);
    expect((await entry(a.id)).eligible).toBeDefined();

    // Payments unlicensed: a claim is not consulted. Licensed: it excludes.
    await setEntitlements(env.t.app, env.orgA, [...BASE, "payments", "metering"]);
    expect((await entry(a.id)).eligible).toBeDefined();
    await withTenant(env.t.app, env.orgA, (tx) => claimPayment(systemEnv(tx, env.orgA), { transactionCode: `QZ${randomUUID().slice(0, 8).toUpperCase()}`, accountNumber: a.number }));
    expect((await entry(a.id)).excluded?.reasons.map((r) => r.reason)).toEqual(["pending_payment_claim"]);
  });

  it("defaults a commitment whose installment was missed, by the job, once, and counts payments (reversed ones stop counting)", async () => {
    const a = await env.account();
    await env.bill(a.id);
    const id = randomUUID();
    const input = { id, accountId: a.id, kind: "installments", total: 2_000n, startsOn: addDays(today, -10), installments: [{ dueOn: addDays(today, -5), amount: 1_000n }, { dueOn: addDays(today, 20), amount: 1_000n }] };
    const first = await col().commitments.create(input);
    expect(first).toMatchObject({ status: "active", goodStanding: false, missedInstallmentNo: 1 });
    expect((await col().commitments.create(input)).id).toBe(id); // replay
    await expectCode(col().commitments.create({ ...input, id: randomUUID() }), "CONFLICT", /already has an active commitment/);
    // A payment since the start covers the first installment.
    const paid = await pay(a.id, 1_000n);
    expect(await col().commitments.get({ id })).toMatchObject({ goodStanding: true, paid: 1_000n, missedInstallmentNo: null });
    // The payment bounces: it no longer counts, the installment is missed again.
    await withTenant(env.t.app, env.orgA, (tx) => reversePayment(tx, env.orgA, { paymentEventId: paid.paymentEventId, reason: "bounced" }));
    expect(await col().commitments.get({ id })).toMatchObject({ goodStanding: false, paid: 0n, missedInstallmentNo: 1 });
    // The daily check defaults it: an event, once, with visible history.
    expect(await col().commitments.check()).toMatchObject({ defaulted: 1 });
    expect(await col().commitments.check()).toMatchObject({ defaulted: 0 });
    const defaulted = await col().commitments.get({ id });
    expect(defaulted).toMatchObject({ status: "defaulted", goodStanding: false });
    expect(defaulted.history.map((h) => [h.kind, h.installmentNo, h.source])).toEqual([["created", null, "api"], ["defaulted", 1, "api"]]); // on demand by a person; the job writes `system`
    const published = await env.rows(sql`select 1 from kernel.outbox_event where organization_id = ${env.orgA} and type = 'collections.commitment_defaulted' and payload->>'commitmentId' = ${id}`);
    expect(published).toHaveLength(1);
    // A defaulted commitment is final; the account can make a new one.
    await expectCode(col().commitments.cancel({ id, note: "x" }), "PRECONDITION_FAILED");
    await col().commitments.create({ ...input, id: randomUUID(), startsOn: today, installments: [{ dueOn: addDays(today, 5), amount: 2_000n }] });
  });

  it("lets the system (the daily job) default a missed commitment", async () => {
    const a = await env.account();
    const id = randomUUID();
    await col().commitments.create({ id, accountId: a.id, kind: "single_promise", total: 800n, startsOn: addDays(today, -10), installments: [{ dueOn: addDays(today, -5), amount: 800n }] });
    const result = await withTenant(env.t.app, env.orgA, (tx) => checkCommitments(systemEnv(tx, env.orgA), today));
    expect(result.defaulted).toBeGreaterThanOrEqual(1);
    const history = (await col().commitments.get({ id })).history;
    expect(history.at(-1)).toMatchObject({ kind: "defaulted", installmentNo: 1, source: "system", actorUserId: null });
  });

  it("completes a commitment that is paid in full", async () => {
    const a = await env.account();
    await env.bill(a.id);
    const id = randomUUID();
    await col().commitments.create({ id, accountId: a.id, kind: "single_promise", total: 1_500n, installments: [{ dueOn: addDays(today, 7), amount: 1_500n }] });
    await pay(a.id, 1_500n);
    expect(await col().commitments.get({ id })).toMatchObject({ status: "active", goodStanding: false }); // paid in full no longer shields
    expect(await col().commitments.check()).toMatchObject({ completed: 1 });
    expect(await col().commitments.get({ id })).toMatchObject({ status: "completed" });
  });

  it("validates schedules by the organization's kinds", async () => {
    const a = await env.account();
    const base = { id: randomUUID(), accountId: a.id, total: 900n };
    await expectCode(col().commitments.create({ ...base, kind: "no_such_kind", installments: [{ dueOn: addDays(today, 5), amount: 900n }] }), "BAD_REQUEST", /Unknown/);
    await expectCode(col().commitments.create({ ...base, kind: "single_promise", installments: [{ dueOn: addDays(today, 5), amount: 400n }, { dueOn: addDays(today, 6), amount: 500n }] }), "BAD_REQUEST", /at most 1/);
    await expectCode(col().commitments.create({ ...base, kind: "installments", installments: [{ dueOn: addDays(today, 5), amount: 400n }] }), "BAD_REQUEST", /add up to/);
    await expectCode(col().commitments.create({ ...base, accountId: randomUUID(), kind: "single_promise", installments: [{ dueOn: addDays(today, 5), amount: 900n }] }), "NOT_FOUND");
  });
});

describe("imported legacy arrears (owner decision)", () => {
  async function importedAccount() {
    const a = await env.account();
    await env.bill(a.id);
    // The bill is marked as imported history, as the Migration loaders mark theirs.
    await env.t.admin.execute(sql`update billing.document set source = 'migration' where account_id = ${a.id}`);
    await env.t.admin.execute(sql`update billing.ledger_transaction set source = 'migration' where organization_id = ${env.orgA} and document_id in (select id from billing.document where account_id = ${a.id})`);
    return a;
  }
  afterEach(() => setSetting(includeImportedSetting.key, { enabled: false }));

  it("starts no stage from imported arrears by default and does once the organization switches it on", async () => {
    const a = await importedAccount();
    const off = await evalAt(50);
    expect(off.hits.find((h) => h.accountId === a.id)).toBeUndefined();
    expect(await tasksOf(a.id)).toEqual([]);
    await setSetting(includeImportedSetting.key, { enabled: true });
    const on = await evalAt(50);
    expect(on.hits.find((h) => h.accountId === a.id)).toMatchObject({ stageKey: "disconnection", includesImported: true });
    expect((await tasksOf(a.id))[0]).toMatchObject({ includesImported: true });
  });

  it("counts only the native part (and its dates) while the setting is off", async () => {
    const a = await importedAccount();
    await env.bill(a.id, "2025-03", { reading: { dial: 125 }, readings: [{ period: "2025-02", kind: "actual", dial: 110 }] });
    // The newer bill is native and due today as well; imported history adds nothing to days or amount.
    const run = await evalAt(10);
    const hit = run.hits.find((h) => h.accountId === a.id)!;
    expect(hit).toMatchObject({ stageKey: "reminder", includesImported: false });
    const native = (await env.rows<{ total: string }>(sql`select total::text from billing.document where account_id = ${a.id} and source <> 'migration'`))[0]!;
    expect(hit.overdue).toBe(BigInt(native.total));
  });

  it("treats an imported opening balance (no document) as imported arrears too", async () => {
    const a = await env.account();
    const tx = randomUUID();
    await env.t.admin.execute(sql`with h as (
        insert into billing.ledger_transaction (id, organization_id, entry_type, currency, entry_count, effective_on, source, idempotency_key, description)
        values (${tx}, ${env.orgA}, 'opening_balance', 'KES', 2, ${addDays(today, -400)}, 'migration', ${`ob-${tx}`}, 'Opening balance') returning id)
      insert into billing.ledger_entry (organization_id, transaction_id, line_no, currency, side, amount, ledger_account, account_id)
      select ${env.orgA}, h.id, e.line_no, 'KES', e.side, 7000, e.ledger_account, ${a.id}
        from h, (values (0, 'debit', 'receivable'), (1, 'credit', 'opening_clearing')) as e(line_no, side, ledger_account)`);
    await env.t.admin.execute(sql`insert into billing.legacy_balance (organization_id, account_id, transaction_id, currency, amount, opening_date, cutover_date, legacy_id, batch_id)
      values (${env.orgA}, ${a.id}, ${tx}, 'KES', 7000, ${addDays(today, -400)}, ${addDays(today, -400)}, ${`L-${a.id}`}, ${randomUUID()})`);
    expect((await evalAt(1)).hits.find((h) => h.accountId === a.id)).toBeUndefined();
    await setSetting(includeImportedSetting.key, { enabled: true });
    expect((await evalAt(1)).hits.find((h) => h.accountId === a.id)).toMatchObject({ stageKey: "disconnection", overdue: 7000n, includesImported: true });
  });
});

describe("balances no document explains", () => {
  it("counts a native transfer-in (a succession) as native arrears, dated by its transaction, even with the imported switch off", async () => {
    const a = await env.account();
    const id = randomUUID();
    await env.t.admin.execute(sql`with h as (
        insert into billing.ledger_transaction (id, organization_id, entry_type, currency, entry_count, effective_on, source, idempotency_key, description)
        values (${id}, ${env.orgA}, 'transfer', 'KES', 2, ${addDays(today, -40)}, 'live', ${`tr-${id}`}, 'Balance transferred in') returning id)
      insert into billing.ledger_entry (organization_id, transaction_id, line_no, currency, side, amount, ledger_account, account_id)
      select ${env.orgA}, h.id, e.line_no, 'KES', e.side, 4000, e.ledger_account, ${a.id}
        from h, (values (0, 'debit', 'receivable'), (1, 'credit', 'transfer_clearing')) as e(line_no, side, ledger_account)`);
    const hit = (await evalAt(1)).hits.find((h) => h.accountId === a.id);
    expect(hit).toMatchObject({ stageKey: "visit", overdue: 4000n, includesImported: false, daysOverdue: 41 });
  });
});

describe("reading disagreements, paging and the worklist export", () => {
  it("keeps an account with an open reading disagreement off the eligible list, with the case reference", async () => {
    const a = await env.account();
    await env.bill(a.id);
    await evalAt(50);
    await setEntitlements(env.t.app, env.orgA, [...BASE, "metering"]);
    const reference = `RD-${randomUUID().slice(0, 6).toUpperCase()}`;
    await env.t.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`insert into metering.reading_disagreement (organization_id, reference, customer_reading_id, staff_reading_id, meter_id, account_id, reason, origin, priority, evidence)
        values (${env.orgA}, ${reference}, ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${a.id}, 'lower', 'detected', 'normal', '{}'::jsonb)`);
    });
    const list = await col().disconnection.list({});
    expect(list.eligible.find((e) => e.accountId === a.id)).toBeUndefined();
    const excluded = list.excluded.find((e) => e.accountId === a.id);
    expect(excluded?.reasons).toMatchObject([{ reason: "open_reading_disagreement", detail: expect.stringContaining(reference) }]);
    // With Metering unlicensed it is not consulted.
    await setEntitlements(env.t.app, env.orgA, [...BASE]);
    expect((await col().disconnection.list({})).eligible.find((e) => e.accountId === a.id)).toBeDefined();
  });

  it("pages the disconnection list and says when it was cut", async () => {
    for (let i = 0; i < 2; i++) {
      const a = await env.account();
      await env.bill(a.id);
    }
    await evalAt(50);
    const whole = await col().disconnection.list({});
    const total = whole.eligible.length + whole.excluded.length;
    expect(total).toBeGreaterThanOrEqual(2);
    expect(whole.truncated).toBe(false);
    const seen: string[] = [];
    let offset: number | undefined = 0;
    let pages = 0;
    while (offset !== undefined) {
      const page = await col().disconnection.list({ limit: 1, offset });
      seen.push(...[...page.eligible, ...page.excluded].map((e) => e.taskId));
      pages += 1;
      expect(page.truncated).toBe(page.nextOffset !== null);
      offset = page.nextOffset ?? undefined;
    }
    expect(pages).toBe(total);
    expect(new Set(seen).size).toBe(total);
  });

  it("exports the collector worklist as a report", async () => {
    const a = await env.account();
    await env.bill(a.id);
    await evalAt(35);
    const [task] = (await tasksOf(a.id)).filter((t) => t.action === "collector_task");
    const run = await env.admin.reports.run({ key: "collections.collector_worklist", params: { status: "open" } });
    expect(run.rows.map((r) => r.taskId)).toContain(task!.id);
    await expectCode(env.clerk().reports.run({ key: "collections.collector_worklist", params: {} }), "FORBIDDEN");
  });
});

describe("the daily job, permissions and isolation", () => {
  it("queues one run per organization and day and runs it; the run is logged", async () => {
    const queued = await scheduleCollections(env.t.app);
    expect(queued).toBeGreaterThanOrEqual(1);
    expect(await scheduleCollections(env.t.app)).toBe(0);
    const ran = await runJobs(env.t.app, jobs, { batch: 20 });
    expect(ran.failed).toBe(0);
    const [job] = await env.rows<{ status: string }>(sql`select status from kernel.job where type = 'collections.evaluate' and organization_id = ${env.orgA}`);
    expect(job!.status).toBe("done");
    const runs = await col().runs.list();
    expect(runs.some((r) => r.trigger === "schedule")).toBe(true);
  });

  it("runs only the commitment check while the rules are off", async () => {
    await setRules(DEFAULT_STAGES, false);
    const before = (await col().runs.list()).length;
    const a = await env.account();
    await env.bill(a.id);
    await col().runs.evaluate({ asOf: addDays(today, 50) }); // on demand always works
    expect((await col().runs.list()).length).toBe(before + 1);
  });

  it("needs the licence and the permission, and does not cross organizations", async () => {
    await expectCode(env.clerk().collections.tasks.list({}), "FORBIDDEN");
    await expectCode(env.bare().collections.tasks.list({}), "NOT_FOUND");
    const a = await env.account();
    await env.bill(a.id);
    await evalAt(50);
    const [task] = await tasksOf(a.id);
    await expectCode(env.outsider().collections.tasks.get({ id: task!.id }), "NOT_FOUND");
    expect(await env.outsider().collections.tasks.list({})).toEqual([]);
  });
});
