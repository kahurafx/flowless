import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transaction } from "./client";
import { collectionTask, collectionTaskEvent, commitment, commitmentEvent, commitmentInstallment, disputeCase, disputeEvent, serviceRequest, writeOffEvent, writeOffRequest } from "./schema";
import { withTenant } from "./tenant";
import { startTestDatabase, tenants, type TestDatabase } from "./testing";

/** Drizzle wraps driver errors; the Postgres error is the `cause`. */
const pgError = (pattern: RegExp) => ({ cause: { message: expect.stringMatching(pattern) } });

let t: TestDatabase;
beforeAll(async () => {
  t = await startTestDatabase();
});
afterAll(() => t?.stop());

const asA = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app, tenants.a.id, fn);
const asB = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app, tenants.b.id, fn);

async function newTask(org: string = tenants.a.id, over: Partial<typeof collectionTask.$inferInsert> = {}) {
  return withTenant(t.app, org, async (tx) => {
    const [row] = await tx
      .insert(collectionTask)
      .values({ organizationId: org, accountId: randomUUID(), stageKey: "s1", stageName: "Stage", action: "collector_task", overdueAmount: 5000n, daysOverdue: 30, oldestDueOn: "2025-01-01", ...over })
      .returning();
    await tx.insert(collectionTaskEvent).values({ organizationId: org, taskId: row!.id, kind: "created", toStatus: "open", source: "system" });
    return row!;
  });
}
const event = (taskId: string, over: Partial<typeof collectionTaskEvent.$inferInsert>) => ({ organizationId: tenants.a.id, taskId, kind: "started" as const, fromStatus: "open" as const, toStatus: "in_progress" as const, source: "api", ...over });

describe("collections tasks (D-01)", () => {
  it("isolates every table by organization", async () => {
    const task = await newTask();
    expect(await asB((tx) => tx.select().from(collectionTask))).toEqual([]);
    expect(await asB((tx) => tx.select().from(collectionTaskEvent))).toEqual([]);
    expect((await asA((tx) => tx.select().from(collectionTask))).map((r) => r.id)).toContain(task.id);
    await expect(asB((tx) => tx.insert(collectionTask).values({ organizationId: tenants.a.id, accountId: randomUUID(), stageKey: "x", stageName: "x", action: "reminder", overdueAmount: 1n, daysOverdue: 1, oldestDueOn: "2025-01-01" }))).rejects.toThrow();
  });

  it("allows one open task per account and stage, and another once it is closed", async () => {
    const accountId = randomUUID();
    const first = await newTask(tenants.a.id, { accountId });
    await expect(newTask(tenants.a.id, { accountId })).rejects.toMatchObject(pgError(/collection_task_one_open|duplicate key/));
    await newTask(tenants.a.id, { accountId, stageKey: "s2" });
    await asA(async (tx) => {
      await tx.insert(collectionTaskEvent).values(event(first.id, { kind: "cancelled", toStatus: "cancelled", outcome: "cleared" }));
      await tx.update(collectionTask).set({ status: "cancelled", closedAt: new Date() }).where(sql`id = ${first.id}`);
    });
    await newTask(tenants.a.id, { accountId });
  });

  it("changes a task only as its newest logged event describes", async () => {
    const task = await newTask();
    // No event: refused.
    await expect(asA((tx) => tx.update(collectionTask).set({ status: "in_progress" }).where(sql`id = ${task.id}`))).rejects.toMatchObject(pgError(/only as its newest logged event/));
    // The event matches: allowed.
    await asA(async (tx) => {
      await tx.insert(collectionTaskEvent).values(event(task.id, {}));
      await tx.update(collectionTask).set({ status: "in_progress" }).where(sql`id = ${task.id}`);
    });
    // A different assignee than the event says: refused.
    await expect(
      asA(async (tx) => {
        await tx.insert(collectionTaskEvent).values(event(task.id, { kind: "assigned", fromStatus: "in_progress", toStatus: "in_progress", assigneeUserId: randomUUID() }));
        await tx.update(collectionTask).set({ assigneeUserId: randomUUID() }).where(sql`id = ${task.id}`);
      }),
    ).rejects.toMatchObject(pgError(/only as its newest logged event/));
    // A closed task is final.
    await asA(async (tx) => {
      await tx.insert(collectionTaskEvent).values(event(task.id, { kind: "completed", fromStatus: "in_progress", toStatus: "done", outcome: "paid" }));
      await tx.update(collectionTask).set({ status: "done", closedAt: new Date() }).where(sql`id = ${task.id}`);
    });
    await expect(
      asA(async (tx) => {
        await tx.insert(collectionTaskEvent).values(event(task.id, { kind: "noted", fromStatus: "done", toStatus: "done", note: "x" }));
        await tx.update(collectionTask).set({ status: "open", closedAt: null }).where(sql`id = ${task.id}`);
      }),
    ).rejects.toThrow();
  });

  it("keeps the event log append-only and the task's identity fixed", async () => {
    const task = await newTask();
    const [e] = await asA((tx) => tx.select().from(collectionTaskEvent).where(sql`task_id = ${task.id}`));
    await expect(asA((tx) => tx.execute(sql`update collections.collection_task_event set note = 'x' where id = ${e!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from collections.collection_task_event where id = ${e!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`update collections.collection_task set account_id = ${randomUUID()} where id = ${task.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from collections.collection_task where id = ${task.id}`))).rejects.toMatchObject(pgError(/permission denied/));
  });

  it("refuses events of the wrong shape", async () => {
    const task = await newTask();
    await expect(asA((tx) => tx.insert(collectionTaskEvent).values(event(task.id, { kind: "completed", fromStatus: "open", toStatus: "done" })))).rejects.toMatchObject(pgError(/collection_task_event_shape/)); // no outcome
    await expect(asA((tx) => tx.insert(collectionTaskEvent).values(event(task.id, { kind: "assigned", fromStatus: "open", toStatus: "open" })))).rejects.toMatchObject(pgError(/collection_task_event_shape/)); // no assignee
    await expect(asA((tx) => tx.insert(collectionTaskEvent).values(event(task.id, { kind: "started", fromStatus: "done", toStatus: "in_progress" })))).rejects.toMatchObject(pgError(/collection_task_event_shape/));
  });
});

describe("commitments (D-02)", () => {
  async function newCommitment(org: string = tenants.a.id) {
    return withTenant(t.app, org, async (tx) => {
      const [row] = await tx.insert(commitment).values({ organizationId: org, accountId: randomUUID(), kind: "installments", total: 3000n, currency: "KES", startsOn: "2025-01-01", source: "api" }).returning();
      await tx.insert(commitmentInstallment).values([1, 2, 3].map((no) => ({ organizationId: org, commitmentId: row!.id, no, dueOn: `2025-0${no + 1}-01`, amount: 1000n })));
      await tx.insert(commitmentEvent).values({ organizationId: org, commitmentId: row!.id, kind: "created", source: "api" });
      return row!;
    });
  }

  it("is insert-only and isolated", async () => {
    const c = await newCommitment();
    expect(await asB((tx) => tx.select().from(commitment))).toEqual([]);
    await expect(asA((tx) => tx.execute(sql`update collections.commitment set total = 1 where id = ${c.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`update collections.commitment_installment set amount = 1 where commitment_id = ${c.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from collections.commitment_event where commitment_id = ${c.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.insert(commitmentInstallment).values({ organizationId: tenants.a.id, commitmentId: c.id, no: 1, dueOn: "2025-06-01", amount: 5n }))).rejects.toMatchObject(pgError(/duplicate key|installment_no_unique/));
  });

  it("writes one terminal event and one created event", async () => {
    const c = await newCommitment();
    await expect(asA((tx) => tx.insert(commitmentEvent).values({ organizationId: tenants.a.id, commitmentId: c.id, kind: "created", source: "api" }))).rejects.toMatchObject(pgError(/created_once|duplicate key/));
    await expect(asA((tx) => tx.insert(commitmentEvent).values({ organizationId: tenants.a.id, commitmentId: c.id, kind: "defaulted", source: "system" }))).rejects.toMatchObject(pgError(/commitment_event_installment/));
    await asA((tx) => tx.insert(commitmentEvent).values({ organizationId: tenants.a.id, commitmentId: c.id, kind: "defaulted", installmentNo: 2, source: "system" }));
    await expect(asA((tx) => tx.insert(commitmentEvent).values({ organizationId: tenants.a.id, commitmentId: c.id, kind: "completed", source: "system" }))).rejects.toMatchObject(pgError(/terminal_once|duplicate key/));
    const other = await newCommitment();
    await expect(asA((tx) => tx.insert(commitmentEvent).values({ organizationId: tenants.a.id, commitmentId: other.id, kind: "cancelled", source: "api" }))).rejects.toMatchObject(pgError(/cancel_note/));
  });

  it("finds organizations for the evaluation", async () => {
    await t.admin.execute(sql`insert into kernel.organization_module (organization_id, module) values (${tenants.a.id}, 'collections') on conflict do nothing`);
    const found = await t.app.execute<{ organization_id: string }>(sql`select * from collections.evaluation_organizations(null, 50)`);
    expect(found.map((r) => r.organization_id)).toContain(tenants.a.id);
    expect(found.map((r) => r.organization_id)).not.toContain(tenants.b.id);
  });
});

describe("service requests (D-03)", () => {
  const request = (over: Partial<typeof serviceRequest.$inferInsert> = {}) => ({ organizationId: tenants.a.id, kind: "disconnection" as const, mode: "work_order" as const, accountId: randomUUID(), workOrderId: randomUUID(), requestedByUserId: randomUUID(), ...over });

  it("isolates by organization, allows one open request per account and kind and one request per work order", async () => {
    const values = request();
    const [row] = await asA((tx) => tx.insert(serviceRequest).values(values).returning());
    expect(await asB((tx) => tx.select().from(serviceRequest))).toEqual([]);
    await expect(asA((tx) => tx.insert(serviceRequest).values(request({ accountId: values.accountId })))).rejects.toMatchObject(pgError(/service_request_one_open|duplicate key/));
    await expect(asA((tx) => tx.insert(serviceRequest).values(request({ workOrderId: values.workOrderId })))).rejects.toMatchObject(pgError(/work_order_once|duplicate key/));
    // The same account may be reconnected while a disconnection is open, and a new disconnection follows a closed one.
    await asA((tx) => tx.insert(serviceRequest).values(request({ accountId: values.accountId, kind: "reconnection" })));
    await asA((tx) => tx.update(serviceRequest).set({ closedAt: new Date(), result: "executed" }).where(sql`id = ${row!.id}`));
    await asA((tx) => tx.insert(serviceRequest).values(request({ accountId: values.accountId })));
  });

  it("closes once, never changes otherwise and is never deleted", async () => {
    const [row] = await asA((tx) => tx.insert(serviceRequest).values(request()).returning());
    await expect(asA((tx) => tx.execute(sql`update collections.service_request set account_id = ${randomUUID()} where id = ${row!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from collections.service_request where id = ${row!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.update(serviceRequest).set({ closedAt: new Date() }).where(sql`id = ${row!.id}`))).rejects.toMatchObject(pgError(/service_request_closed/));
    await asA((tx) => tx.update(serviceRequest).set({ closedAt: new Date(), result: "held", resultNote: "Paid" }).where(sql`id = ${row!.id}`));
    await expect(asA((tx) => tx.update(serviceRequest).set({ result: "executed" }).where(sql`id = ${row!.id}`))).rejects.toMatchObject(pgError(/closed service request/));
  });

  it("needs a work order for the work order mode and a reason for the office mode", async () => {
    await expect(asA((tx) => tx.insert(serviceRequest).values(request({ workOrderId: null })))).rejects.toMatchObject(pgError(/service_request_work_order/));
    await expect(asA((tx) => tx.insert(serviceRequest).values(request({ mode: "office", workOrderId: null })))).rejects.toMatchObject(pgError(/office_reason/));
  });
});

describe("write-off requests (D-05)", () => {
  const ask = (over: Partial<typeof writeOffRequest.$inferInsert> = {}) => ({
    id: randomUUID(),
    organizationId: tenants.a.id,
    kind: "write_off" as const,
    accountId: randomUUID(),
    amount: 5000n,
    reasonCode: "UNCOLLECTABLE",
    note: "Gone",
    approvalId: randomUUID(),
    requestedByUserId: randomUUID(),
    ...over,
  });

  it("isolates by organization, takes one decision, one posting and many failures, and is never edited or deleted", async () => {
    const values = ask();
    await asA((tx) => tx.insert(writeOffRequest).values(values));
    expect(await asB((tx) => tx.select().from(writeOffRequest))).toEqual([]);
    const log = (kind: "requested" | "approved" | "rejected" | "posted" | "post_failed") => ({ organizationId: tenants.a.id, requestId: values.id, kind });
    await asA((tx) => tx.insert(writeOffEvent).values(log("requested")));
    await asA((tx) => tx.insert(writeOffEvent).values(log("approved")));
    await expect(asA((tx) => tx.insert(writeOffEvent).values(log("rejected")))).rejects.toMatchObject(pgError(/one_decision|duplicate key/));
    await asA((tx) => tx.insert(writeOffEvent).values(log("post_failed")));
    await asA((tx) => tx.insert(writeOffEvent).values(log("post_failed")));
    await asA((tx) => tx.insert(writeOffEvent).values(log("posted")));
    await expect(asA((tx) => tx.insert(writeOffEvent).values(log("posted")))).rejects.toMatchObject(pgError(/one_posted|duplicate key/));
    await expect(asA((tx) => tx.execute(sql`update collections.write_off_request set amount = 1 where id = ${values.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from collections.write_off_event where request_id = ${values.id}`))).rejects.toMatchObject(pgError(/permission denied/));
  });

  it("refuses a non-positive amount, an unknown kind, a second request on one approval and an event for another tenant's request", async () => {
    await expect(asA((tx) => tx.insert(writeOffRequest).values(ask({ amount: 0n })))).rejects.toMatchObject(pgError(/amount_positive/));
    await expect(asA((tx) => tx.execute(sql`insert into collections.write_off_request (id, organization_id, kind, account_id, amount, reason_code, note, approval_id, requested_by_user_id) values (${randomUUID()}, ${tenants.a.id}, 'gift', ${randomUUID()}, 5, 'X', 'x', ${randomUUID()}, ${randomUUID()})`))).rejects.toMatchObject(pgError(/kind_valid/));
    const first = ask();
    await asA((tx) => tx.insert(writeOffRequest).values(first));
    await expect(asA((tx) => tx.insert(writeOffRequest).values(ask({ approvalId: first.approvalId })))).rejects.toMatchObject(pgError(/approval_once|duplicate key/));
    await expect(asB((tx) => tx.insert(writeOffEvent).values({ organizationId: tenants.b.id, requestId: first.id, kind: "requested" }))).rejects.toMatchObject(pgError(/foreign key|request_fk/));
  });
});

describe("dispute cases (D-04)", () => {
  const base = (over: Partial<typeof disputeCase.$inferInsert> = {}) => ({ organizationId: tenants.a.id, reference: `DP-${randomUUID().slice(0, 6)}`, accountId: randomUUID(), subjectKey: "account", summary: "Disputed", origin: "staff" as const, openedByUserId: randomUUID(), ...over });
  const log = (disputeId: string, over: Partial<typeof disputeEvent.$inferInsert>) => ({ organizationId: tenants.a.id, disputeId, kind: "noted" as const, fromStatus: "open" as const, toStatus: "open" as const, note: "n", source: "api", ...over });

  it("allows one open case per account and subject, derives the subject key and frees it when closed", async () => {
    const accountId = randomUUID();
    const billId = randomUUID();
    const [first] = await asA((tx) => tx.insert(disputeCase).values(base({ accountId, subjectKey: `bill:${billId}`, billDocumentId: billId })).returning());
    await expect(asA((tx) => tx.insert(disputeCase).values(base({ accountId, subjectKey: `bill:${billId}`, billDocumentId: billId })))).rejects.toMatchObject(pgError(/dispute_case_one_open|duplicate key/));
    await expect(asA((tx) => tx.insert(disputeCase).values(base({ accountId, subjectKey: "account", billDocumentId: randomUUID() })))).rejects.toMatchObject(pgError(/dispute_case_subject/));
    await asA((tx) => tx.insert(disputeCase).values(base({ accountId, period: "2025-02", subjectKey: "period:2025-02" })));
    await asA((tx) => tx.insert(disputeEvent).values(log(first!.id, { kind: "cancelled", toStatus: "cancelled", note: "Withdrawn" })));
    await asA((tx) => tx.update(disputeCase).set({ status: "cancelled", closedAt: new Date() }).where(sql`id = ${first!.id}`));
    await asA((tx) => tx.insert(disputeCase).values(base({ accountId, subjectKey: `bill:${billId}`, billDocumentId: billId })));
  });

  it("changes status only as the newest logged event describes, and a closed case is final", async () => {
    const [row] = await asA((tx) => tx.insert(disputeCase).values(base()).returning());
    await expect(asA((tx) => tx.update(disputeCase).set({ status: "approved" }).where(sql`id = ${row!.id}`))).rejects.toMatchObject(pgError(/newest logged event|dispute_case_closed/));
    await asA((tx) => tx.insert(disputeEvent).values(log(row!.id, { kind: "rebate_proposed", toStatus: "pending_approval" })));
    await expect(asA((tx) => tx.update(disputeCase).set({ status: "approved" }).where(sql`id = ${row!.id}`))).rejects.toMatchObject(pgError(/newest logged event/));
    await asA((tx) => tx.update(disputeCase).set({ status: "pending_approval", rebateAmount: 500n }).where(sql`id = ${row!.id}`));
    await asA((tx) => tx.insert(disputeEvent).values(log(row!.id, { kind: "rebate_approved", fromStatus: "pending_approval", toStatus: "approved" })));
    await asA((tx) => tx.update(disputeCase).set({ status: "approved" }).where(sql`id = ${row!.id}`));
    await asA((tx) => tx.insert(disputeEvent).values(log(row!.id, { kind: "rebate_posted", fromStatus: "approved", toStatus: "closed", note: null })));
    await expect(asA((tx) => tx.update(disputeCase).set({ status: "closed", closedAt: new Date() }).where(sql`id = ${row!.id}`))).rejects.toMatchObject(pgError(/dispute_case_outcome_on_close/));
    await asA((tx) => tx.update(disputeCase).set({ status: "closed", outcome: "partly", closedAt: new Date() }).where(sql`id = ${row!.id}`));
    await asA((tx) => tx.insert(disputeEvent).values(log(row!.id, { kind: "rebate_rejected", fromStatus: "pending_approval", toStatus: "open", note: null })));
    await expect(asA((tx) => tx.update(disputeCase).set({ status: "open", closedAt: null, outcome: null }).where(sql`id = ${row!.id}`))).rejects.toMatchObject(pgError(/closed dispute case/));
  });

  it("keeps the log insert-only, checks each event's shape, never deletes a case and isolates tenants", async () => {
    const [row] = await asA((tx) => tx.insert(disputeCase).values(base()).returning());
    const [ev] = await asA((tx) => tx.insert(disputeEvent).values(log(row!.id, {})).returning());
    await expect(asA((tx) => tx.execute(sql`update collections.dispute_event set note = 'x' where id = ${ev!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from collections.dispute_event where id = ${ev!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from collections.dispute_case where id = ${row!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`update collections.dispute_case set summary = 'x' where id = ${row!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.insert(disputeEvent).values(log(row!.id, { kind: "rebate_posted", toStatus: "closed" })))).rejects.toMatchObject(pgError(/dispute_event_shape/));
    await expect(asA((tx) => tx.insert(disputeEvent).values(log(row!.id, { kind: "noted", note: null })))).rejects.toMatchObject(pgError(/dispute_event_shape/));
    expect(await asB((tx) => tx.select().from(disputeCase).where(sql`id = ${row!.id}`))).toEqual([]);
    expect(await asB((tx) => tx.select().from(disputeEvent).where(sql`id = ${ev!.id}`))).toEqual([]);
  });
});
