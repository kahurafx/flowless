import { auditLog, outboxEvent } from "@flowless/db";
import { workOrder } from "@flowless/db/schema/work-orders";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { and, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { defineWorkKind } from "../../../kernel/work";
import { addMember, callerFor, type Member } from "../../../test-support";
import { partId, planParts, roundRobin, sweepParts } from "../bulk";
import { createHarness, expectCode, type Harness } from "./harness";

// Bulk jobs (W-01, W-02): a parent job and one part per person for a DMA, ported from Majimap's createBulk
// for the kinds with no roster, on Flowless permissions, scope, the outbox, audit and notifications.

describe("bulk planning (pure)", () => {
  it("splits evenly, in order, into parts no bigger than the size", () => {
    expect(planParts(45, 20)).toEqual([15, 15, 15]);
    expect(planParts(41, 20)).toEqual([14, 14, 13]);
    expect(planParts(20, 20)).toEqual([20]);
    expect(planParts(0, 20)).toEqual([]);
    for (const n of [1, 19, 21, 150, 151, 999]) expect(planParts(n, 100).reduce((a, b) => a + b, 0)).toBe(n);
  });
  it("hands parts out in turn, and leaves them unassigned when there is nobody", () => {
    expect(roundRobin(5, ["a", "b"])).toEqual(["a", "b", "a", "b", "a"]);
    expect(roundRobin(2, [])).toEqual([null, null]);
  });
  it("makes one part per person, and one when nobody is named", () => {
    expect(sweepParts(0)).toEqual([1]);
    expect(sweepParts(1)).toEqual([1]);
    expect(sweepParts(3)).toEqual([1, 1, 1]);
  });
  it("derives a stable, distinct, valid uuid for each part", () => {
    const parent = randomUUID();
    expect(partId(parent, 1)).toBe(partId(parent, 1));
    expect(partId(parent, 1)).not.toBe(partId(parent, 2));
    expect(partId(parent, 1)).not.toBe(partId(randomUUID(), 1));
    expect(partId(parent, 1)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

let t: TestDatabase;
let h: Harness;
let owner: Member;
let supervisor: Member;
let tech: Member;
let tech2: Member;
let ownerB: Member;
let dmaA: string;
let dmaB: string;
let zone: string;

beforeAll(async () => {
  t = await startTestDatabase();
  h = createHarness(t);
  for (const [key, label] of [["capture_nodes", "Capture nodes"], ["capture_pipes", "Capture pipes"]] as const) {
    h.work.registerWorkKind(
      defineWorkKind({ key, module: "gis", label, target: "area", review: "required", tier: "basic", gis: "creates", bulk: { hint: `${label} hint` } }),
    );
  }
  h.work.registerWorkKind(
    defineWorkKind({ key: "capture_customers", module: "gis", label: "Customers", target: "area", review: "required", tier: "basic", gis: "creates", bulk: { hint: "x", roster: "customers" } }),
  );
  await setEntitlements(t.app, tenants.a.id, ["gis", "work-orders"]);
  owner = await addMember(t, tenants.a.id, "owner");
  supervisor = await addMember(t, tenants.a.id, "supervisor");
  tech = await addMember(t, tenants.a.id, "technician");
  tech2 = await addMember(t, tenants.a.id, "technician");
  ownerB = await addMember(t, tenants.b.id, "owner");
  const hierarchy = callerFor(t, owner).hierarchy;
  const code = () => randomUUID().slice(0, 5).toUpperCase();
  const scheme = await hierarchy.createArea({ level: "scheme", code: code(), name: "Scheme" });
  zone = (await hierarchy.createArea({ level: "zone", code: code(), name: "Zone", parentId: scheme.id })).id;
  dmaA = (await hierarchy.createArea({ level: "dma", code: code(), name: "DMA A", parentId: zone })).id;
  dmaB = (await hierarchy.createArea({ level: "dma", code: code(), name: "DMA B", parentId: zone })).id;
  // tech2 only covers DMA B; everyone else covers everywhere.
  await callerFor(t, owner).access.setScope({ userId: tech2.userId, areaIds: [dmaB], routeIds: [] });
});
afterAll(() => t?.stop());

const wo = (m: Member) => h.as(m).workOrders;
const bulk = (over: Partial<Parameters<ReturnType<typeof wo>["createBulk"]>[0]> = {}, m: Member = owner) =>
  wo(m).createBulk({ id: randomUUID(), kind: "capture_nodes", areaId: dmaA, title: "Capture Zone A", ...over });
const audited = (ids: string[]) => t.admin.select({ action: auditLog.action, id: auditLog.subjectId }).from(auditLog).where(inArray(auditLog.subjectId, ids));
const outbox = (ids: string[]) =>
  t.admin.select().from(outboxEvent).where(and(eq(outboxEvent.type, "work_order.created"), inArray(sql`${outboxEvent.payload}->>'workOrderId'`, ids)));
const jobCount = async () => (await t.admin.select({ n: sql<number>`count(*)::int` }).from(workOrder))[0]!.n;

describe("createBulk", () => {
  it("splits a sweep by person: one parent and one part each, handed out, audited, published and notified", async () => {
    const parent = await bulk({ assigneeIds: [tech.userId, supervisor.userId] });
    expect(parent.partIds).toHaveLength(2);
    expect(parent.parent.areaId).toBe(dmaA);
    expect(parent.parent.assignedToUserId).toBeNull();
    expect(parent.parent.review).toBe("required");
    const parts = (await wo(owner).list({ parentId: parent.id })).sort((a, b) => a.code.localeCompare(b.code));
    expect(parts.map((p) => p.assignedToUserId)).toEqual([tech.userId, supervisor.userId]);
    expect(parts.every((p) => p.kind === "capture_nodes" && p.areaId === dmaA && p.parentId === parent.id)).toBe(true);
    expect(parts.map((p) => p.title)).toEqual(["Capture Zone A · part 1 of 2", "Capture Zone A · part 2 of 2"]);
    expect(parts.every((p) => p.dueAt.getTime() > Date.now())).toBe(true);

    const ids = [parent.id, ...parent.partIds];
    expect((await audited(ids)).filter((a) => a.action === "work_orders.create")).toHaveLength(3);
    expect(await outbox(ids)).toHaveLength(3);
    const inbox = await callerFor(t, tech).notifications.list();
    expect(inbox.some((n) => n.link === `/work-orders/${parts[0]!.id}`)).toBe(true);
    expect((await wo(tech).mine()).map((j) => j.id)).toContain(parts[0]!.id);
  });

  it("answers a retry with the same job and adds nothing", async () => {
    const id = randomUUID();
    const first = await bulk({ id, assigneeIds: [tech.userId] });
    const before = await jobCount();
    const again = await bulk({ id, assigneeIds: [tech.userId] });
    expect(again.id).toBe(first.id);
    expect(again.partIds).toEqual(first.partIds);
    expect(await jobCount()).toBe(before);
    expect(await outbox([id, ...first.partIds])).toHaveLength(2);
    await expectCode(bulk({ id }, supervisor), "CONFLICT");
  });

  it("makes one unassigned part when nobody is named, left in the managers' pool", async () => {
    const parent = await bulk({ kind: "capture_pipes" });
    expect(parent.partIds).toHaveLength(1);
    const [part] = await wo(owner).list({ parentId: parent.id });
    expect(part!.assignedToUserId).toBeNull();
    expect((await wo(owner).list({ unassigned: true })).map((j) => j.id)).toContain(part!.id);
  });

  it("needs work_orders:assign", async () => {
    await expectCode(bulk({}, tech), "FORBIDDEN");
    await expectCode(wo(tech).bulkPreview({ kind: "capture_nodes", areaId: dmaA }), "FORBIDDEN");
    expect((await bulk({}, supervisor)).partIds).toHaveLength(1);
  });

  it("is not there when neither Work Orders nor GIS is licensed, and works on GIS alone", async () => {
    await expectCode(wo(ownerB).createBulk({ id: randomUUID(), kind: "capture_nodes", areaId: dmaA, title: "x" }), "NOT_FOUND");
    await setEntitlements(t.app, tenants.b.id, ["gis"]);
    try {
      const h2 = callerFor(t, ownerB).hierarchy;
      const c = () => randomUUID().slice(0, 5).toUpperCase();
      const s = await h2.createArea({ level: "scheme", code: c(), name: "B scheme" });
      const area = await h2.createArea({ level: "dma", code: c(), name: "B DMA", parentId: s.id });
      const made = await wo(ownerB).createBulk({ id: randomUUID(), kind: "capture_nodes", areaId: area.id, title: "GIS only" });
      expect(made.partIds).toHaveLength(1);
      // An id that belongs to another organization is in use, not an internal error.
      await expectCode(bulk({ id: made.id }), "CONFLICT");
      await expectCode(bulk({ id: made.partIds[0]! }), "CONFLICT");
    } finally {
      await setEntitlements(t.app, tenants.b.id, []);
    }
    await setEntitlements(t.app, tenants.a.id, ["work-orders"]);
    try {
      await expectCode(bulk(), "BAD_REQUEST"); // the sweep kinds belong to GIS, which is not licensed here
    } finally {
      await setEntitlements(t.app, tenants.a.id, ["gis", "work-orders"]);
    }
  });

  it("refuses an assignee who does not cover the DMA, or does not carry out jobs, and creates nothing", async () => {
    const before = await jobCount();
    await expectCode(bulk({ assigneeIds: [tech.userId, tech2.userId] }), "BAD_REQUEST");
    const cashier = await addMember(t, tenants.a.id, "cashier");
    await expectCode(bulk({ assigneeIds: [cashier.userId] }), "BAD_REQUEST");
    await expectCode(bulk({ assigneeIds: [randomUUID()] }), "BAD_REQUEST");
    expect(await jobCount()).toBe(before);
    expect((await bulk({ areaId: dmaB, assigneeIds: [tech2.userId] })).partIds).toHaveLength(1);
  });

  it("takes only a live DMA inside the caller's scope", async () => {
    await expectCode(bulk({ areaId: zone }), "BAD_REQUEST");
    await expectCode(bulk({ areaId: randomUUID() }), "BAD_REQUEST");
    const scoped = await addMember(t, tenants.a.id, "supervisor");
    await callerFor(t, owner).access.setScope({ userId: scoped.userId, areaIds: [dmaB], routeIds: [] });
    await expectCode(bulk({ areaId: dmaA }, scoped), "BAD_REQUEST");
    await expectCode(wo(scoped).bulkPreview({ kind: "capture_nodes", areaId: dmaA }), "BAD_REQUEST");
    expect((await bulk({ areaId: dmaB }, scoped)).partIds).toHaveLength(1);
    const archived = await callerFor(t, owner).hierarchy.createArea({ level: "dma", code: randomUUID().slice(0, 5).toUpperCase(), name: "Old", parentId: zone });
    await callerFor(t, owner).hierarchy.archiveArea({ id: archived.id });
    await expectCode(bulk({ areaId: archived.id }), "BAD_REQUEST");
  });

  it("offers only bulk kinds that need no list, and keeps them out of plain create", async () => {
    await expectCode(bulk({ kind: "inspection_general" }), "BAD_REQUEST"); // not a bulk kind
    await expectCode(bulk({ kind: "capture_customers" }), "BAD_REQUEST"); // needs Accounts' list: not built
    await expectCode(bulk({ kind: "nope" }), "BAD_REQUEST");
    await expectCode(wo(owner).create({ title: "x", kind: "capture_nodes", areaId: dmaA }), "BAD_REQUEST");
    const kinds = await wo(owner).kinds();
    expect(kinds.find((k) => k.key === "capture_nodes")).toMatchObject({ canRaise: false, canBulk: true, bulk: { hint: "Capture nodes hint" } });
    expect(kinds.find((k) => k.key === "capture_customers")).toMatchObject({ canRaise: false, canBulk: false });
    expect(kinds.find((k) => k.key === "inspection_general")).toMatchObject({ canRaise: true, canBulk: false, bulk: null });
    expect((await wo(tech).kinds()).find((k) => k.key === "capture_nodes")!.canBulk).toBe(false);
  });
});

describe("bulkPreview", () => {
  it("names the DMA, lists who covers it and counts the jobs", async () => {
    const p = await wo(owner).bulkPreview({ kind: "capture_nodes", areaId: dmaA, assigneeIds: [tech.userId, tech2.userId] });
    expect(p.area).toMatchObject({ id: dmaA, name: "DMA A" });
    expect(p.kind).toMatchObject({ key: "capture_nodes", hint: "Capture nodes hint" });
    expect(p.eligibleUserIds).toContain(tech.userId);
    expect(p.eligibleUserIds).not.toContain(tech2.userId);
    expect(p.refused.map((r) => r.userId)).toEqual([tech2.userId]);
    expect(p).toMatchObject({ parts: 2, jobs: 3, unassignedParts: 0 });
    expect(await wo(owner).bulkPreview({ kind: "capture_pipes", areaId: dmaB })).toMatchObject({ parts: 1, jobs: 2, unassignedParts: 1 });
    expect((await wo(owner).bulkPreview({ kind: "capture_pipes", areaId: dmaB })).eligibleUserIds).toContain(tech2.userId);
    await expectCode(wo(owner).bulkPreview({ kind: "capture_customers", areaId: dmaA }), "BAD_REQUEST");
    await expectCode(wo(owner).bulkPreview({ kind: "capture_nodes", areaId: zone }), "BAD_REQUEST");
  });
});
