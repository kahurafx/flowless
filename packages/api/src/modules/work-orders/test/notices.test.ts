import { withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { onBehalfEnv } from "../../../kernel/action-env";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { raiseException } from "../../../kernel/exception-store";
import { staffSmsKey } from "../../../kernel/member-phone";
import { defineWorkKind } from "../../../kernel/work";
import { addMember, callerFor, type Member } from "../../../test-support";
import { raiseWorkOrder, type RaiseWorkOrder } from "../raise";
import { createHarness, expectCode, type Harness } from "./harness";

// Assignment notices (W-02, K-07, N-07): one path for create, assign, bulk and raiseWorkOrder, on the
// channels the organization chose, never in the way of the job.

let t: TestDatabase;
let h: Harness;
let owner: Member;
let supervisor: Member;
let tech: Member;
let tech2: Member;
let dma: string;
const A = tenants.a.id;

beforeAll(async () => {
  t = await startTestDatabase();
  h = createHarness(t);
  h.work.registerWorkKind(defineWorkKind({ key: "capture_nodes", module: "gis", label: "Capture nodes", target: "area", review: "required", tier: "basic", gis: "creates", bulk: { hint: "x" } }));
  await setEntitlements(t.app, A, ["gis", "work-orders", "communications"]);
  owner = await addMember(t, A, "owner");
  supervisor = await addMember(t, A, "supervisor");
  tech = await addMember(t, A, "technician");
  tech2 = await addMember(t, A, "technician");
  const hierarchy = callerFor(t, owner).hierarchy;
  const scheme = await hierarchy.createArea({ level: "scheme", code: "NS", name: "Scheme" });
  const zone = await hierarchy.createArea({ level: "zone", code: "NZ", name: "Zone", parentId: scheme.id });
  dma = (await hierarchy.createArea({ level: "dma", code: "ND", name: "DMA", parentId: zone.id })).id;
});
afterAll(() => t?.stop());

const version = async () => (await callerFor(t, owner).config.list()).find((s) => s.key === "work-orders.notifications")!.latestVersion;
const choose = async (value: { inApp?: boolean; sms?: boolean }) =>
  callerFor(t, owner).config.set({ key: "work-orders.notifications", value, expectedVersion: await version() });

beforeEach(async () => {
  await t.admin.execute(sql`delete from kernel.config_version where organization_id = ${A} and key = 'work-orders.notifications'`);
  await t.admin.execute(sql`delete from kernel.exception where organization_id = ${A}`);
  await setEntitlements(t.app, A, ["gis", "work-orders", "communications"]);
});

const wo = (m: Member) => h.as(m).workOrders;
const create = (assigneeId: string | null, m: Member = supervisor, id: string = randomUUID()) =>
  wo(m).create({ id, title: "Fix the valve", kind: "leak", assetId: h.asset(A), assigneeId });
const inbox = (jobId: string) =>
  t.admin.execute<{ recipient_user_id: string; title: string; body: string; topic: string }>(
    sql`select recipient_user_id, title, body, topic from kernel.notification where organization_id = ${A} and link = ${`/work-orders/${jobId}`} order by created_at`,
  );
const texts = (code: string) =>
  t.admin.execute<{ payload: { to: { userId?: string; phone?: string }; template: string; data: Record<string, unknown>; dedupeKey: string } }>(
    sql`select payload from kernel.outbox_event where organization_id = ${A} and type = 'notification.requested' and payload->'data'->>'code' = ${code} order by occurred_at`,
  );
const open = () =>
  t.admin.execute<{ dedupe_key: string; owner_user_id: string | null; occurrences: number; source: string; title: string }>(
    sql`select dedupe_key, owner_user_id, occurrences, source, title from kernel.exception where organization_id = ${A} and status <> 'resolved' order by dedupe_key`,
  );
const raise = (over: Partial<RaiseWorkOrder> & { assigneeId: string | null }, as: { userId: string; source: "system" | "web" }) =>
  withTenant(t.app, A, (tx) =>
    raiseWorkOrder({ ...onBehalfEnv(tx, A, { userId: as.userId, label: "Test" }), source: as.source }, h.work, {
      id: randomUUID(),
      kind: "disconnection",
      title: "Disconnect account 1",
      assetId: h.asset(A),
      source: "Collections",
      ...over,
    }),
  );

describe("the work-orders.notifications setting", () => {
  it("defaults to the inbox only, and only settings:manage changes it", async () => {
    const found = (await callerFor(t, owner).config.list()).find((s) => s.key === "work-orders.notifications");
    expect(found).toMatchObject({ value: { inApp: true, sms: false }, isDefault: true });
    await expectCode(callerFor(t, supervisor).config.set({ key: "work-orders.notifications", value: { sms: true }, expectedVersion: 0 }), "FORBIDDEN");

    const job = await create(tech.userId);
    expect(await inbox(job.id)).toEqual([{ recipient_user_id: tech.userId, title: `${job.code} is assigned to you`, body: "Fix the valve", topic: "work_orders.assigned" }]);
    expect(await texts(job.code)).toHaveLength(0);
  });

  it("sends on the chosen channels: both, SMS only, or neither", async () => {
    await choose({ sms: true });
    const both = await create(tech.userId);
    expect(await inbox(both.id)).toHaveLength(1);
    const [sms] = await texts(both.code);
    expect(sms!.payload).toMatchObject({ to: { userId: tech.userId }, template: "work_orders.assigned", data: { code: both.code, title: "Fix the valve" } });
    expect(sms!.payload.to.phone).toBeUndefined();

    await choose({ inApp: false, sms: true });
    const only = await create(tech.userId);
    expect(await inbox(only.id)).toHaveLength(0);
    expect(await texts(only.code)).toHaveLength(1);

    await choose({ inApp: false, sms: false });
    const none = await create(tech.userId);
    expect(await inbox(none.id)).toHaveLength(0);
    expect(await texts(none.code)).toHaveLength(0);
  });
});

describe("who is told", () => {
  beforeEach(() => choose({ sms: true }).then(() => undefined));

  it("create: once, not again on a retry, and not the person who assigns themselves or nobody", async () => {
    const id = randomUUID();
    const assetId = h.asset(A);
    const input = { id, title: "Fix", kind: "leak", assetId, assigneeId: tech.userId };
    const job = await wo(supervisor).create(input);
    await wo(supervisor).create(input);
    expect(await inbox(id)).toHaveLength(1);
    expect(await texts(job.code)).toHaveLength(1);

    const mine = await create(supervisor.userId);
    expect(await inbox(mine.id)).toHaveLength(0);
    expect(await texts(mine.code)).toHaveLength(0);
    const nobody = await create(null);
    expect(await texts(nobody.code)).toHaveLength(0);
  });

  it("assign and reassign: the new person each time, including when a job comes back; a crew alone tells nobody", async () => {
    const job = await create(null);
    await wo(supervisor).assign({ id: job.id, assigneeId: tech.userId });
    await wo(supervisor).assign({ id: job.id, assigneeId: tech.userId });
    await wo(supervisor).assign({ id: job.id, assigneeId: tech2.userId });
    await wo(supervisor).assign({ id: job.id, assigneeId: tech.userId });
    await wo(supervisor).assign({ id: job.id, assigneeId: supervisor.userId });
    expect((await inbox(job.id)).map((n) => n.recipient_user_id)).toEqual([tech.userId, tech2.userId, tech.userId]);
    expect((await texts(job.code)).map((e) => e.payload.to.userId)).toEqual([tech.userId, tech2.userId, tech.userId]);

    const crew = await wo(owner).crews.create({ name: "Night crew" });
    await wo(owner).crews.addMember({ crewId: crew.id, userId: tech.userId });
    const crewJob = await create(null);
    await wo(supervisor).assign({ id: crewJob.id, assigneeId: null, crewId: crew.id });
    expect(await inbox(crewJob.id)).toHaveLength(0);
    expect(await texts(crewJob.code)).toHaveLength(0);
  });

  it("bulk: each person their own part, never the caller, never again on a retry", async () => {
    const input = { id: randomUUID(), kind: "capture_nodes", areaId: dma, title: "Sweep", assigneeIds: [tech.userId, supervisor.userId] };
    await wo(supervisor).createBulk(input);
    await wo(supervisor).createBulk(input);
    const parts = await wo(owner).list({ parentId: input.id });
    for (const part of parts) {
      const expected = part.assignedToUserId === tech.userId ? 1 : 0;
      expect(await inbox(part.id)).toHaveLength(expected);
      expect(await texts(part.code)).toHaveLength(expected);
    }
    expect(await inbox(input.id)).toHaveLength(0);
  });

  it("raiseWorkOrder: tells the assignee once, not on a replay, and not a person raising for themselves", async () => {
    const id = randomUUID();
    const assetId = h.asset(A);
    const first = await raise({ id, assetId, assigneeId: tech.userId }, { userId: supervisor.userId, source: "web" });
    const again = await raise({ id, assetId, assigneeId: tech.userId }, { userId: supervisor.userId, source: "web" });
    expect(again.replayed).toBe(true);
    expect(await inbox(id)).toHaveLength(1);
    expect(await texts(first.code)).toHaveLength(1);

    const self = await raise({ assigneeId: supervisor.userId }, { userId: supervisor.userId, source: "web" });
    expect(await inbox(self.id)).toHaveLength(0);
    expect(await texts(self.code)).toHaveLength(0);
    const unassigned = await raise({ assigneeId: null }, { userId: supervisor.userId, source: "system" });
    expect(await texts(unassigned.code)).toHaveLength(0);
  });

  it("raiseWorkOrder by the system tells the assignee even when the job is in their own name", async () => {
    const job = await raise({ assigneeId: supervisor.userId }, { userId: supervisor.userId, source: "system" });
    expect(await inbox(job.id)).toHaveLength(1);
    expect(await texts(job.code)).toHaveLength(1);
  });
});

describe("a notice that cannot go out never stops the job", () => {
  it("SMS on without Communications: one exception for the organization, closed when SMS is switched off or Communications returns", async () => {
    await choose({ sms: true });
    await setEntitlements(t.app, A, ["gis", "work-orders"]);
    const first = await create(tech.userId);
    await create(tech2.userId);
    expect(await inbox(first.id)).toHaveLength(1);
    expect(await texts(first.code)).toHaveLength(0);
    expect(await open()).toEqual([expect.objectContaining({ dedupe_key: "work_orders.notify:sms_unlicensed", owner_user_id: owner.userId, occurrences: 2, source: "work-orders" })]);

    await setEntitlements(t.app, A, ["gis", "work-orders", "communications"]);
    await create(tech.userId);
    expect(await open()).toEqual([]);

    await setEntitlements(t.app, A, ["gis", "work-orders"]);
    await create(tech.userId);
    expect(await open()).toHaveLength(1);
    await withTenant(t.app, A, (tx) =>
      raiseException(tx, A, { type: "UNDELIVERED_MESSAGE", source: "communications", title: "No number", subject: { kind: "member", ref: tech.userId }, dedupeKey: staffSmsKey(tech.userId, "no_phone") }),
    );
    await choose({ sms: false });
    expect(await open()).toEqual([]);
  });

  it("a failing notice becomes an exception per person, and the next good one closes it", async () => {
    await t.admin.execute(
      sql`insert into kernel.config_version (organization_id, key, version, value, effective_from) values (${A}, 'work-orders.notifications', 1, '{"sms":"yes"}', now())`,
    );
    const first = await create(tech.userId);
    const raised = await raise({ assigneeId: tech.userId }, { userId: supervisor.userId, source: "system" });
    expect(first.code).toBeTruthy();
    expect(raised.replayed).toBe(false);
    expect(await open()).toEqual([expect.objectContaining({ dedupe_key: `work_orders.notify:failed:${tech.userId}`, owner_user_id: owner.userId, occurrences: 2 })]);

    await t.admin.execute(sql`delete from kernel.config_version where organization_id = ${A} and key = 'work-orders.notifications'`);
    await create(tech.userId);
    expect(await open()).toEqual([]);
  });
});
