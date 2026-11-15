import { enqueueEvent, recordAudit, withTenant } from "@flowless/db";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { UserActionEnv } from "../../../kernel/action-env";
import { recordFieldDisconnection, recordFieldReconnection, type FieldDisconnectionInput } from "../index";
import { expectCode, setupBillingEnv, type BillingEnv } from "./test-support";

// B-12 step 1: the "final bill pending" queue, the `billing.finalBill` timing and supersede on reconnect.

let env: BillingEnv;
let schemeId: string;
const at = (iso: string) => new Date(`${iso}T08:00:00Z`);
const HISTORY: [string, number][] = [["2024-12-31", 105], ["2025-01-31", 115], ["2025-02-27", 130]];

async function setTiming(timing: "immediate" | "review") {
  const current = (await env.admin.config.list()).find((s) => s.key === "billing.finalBill");
  await env.admin.config.set({ key: "billing.finalBill", value: { timing }, expectedVersion: current?.version ?? 0 });
}

/** The published functions, called as the field flow will: one transaction, the owner acting. */
const asOwner = <T>(fn: (e: UserActionEnv, viewer: { userId: string; scope: { kind: "all" } }) => Promise<T>) =>
  withTenant(env.pool.db, env.orgA, (tx) => {
    const userId = env.members.admin.userId;
    const e: UserActionEnv = {
      tx,
      organizationId: env.orgA,
      actor: { userId },
      source: "api",
      audit: (note) => recordAudit(tx, { ...note, organizationId: env.orgA, source: "api", actorUserId: userId, actorLabel: "Test" }),
      publish: (event, payload) => enqueueEvent(tx, { organizationId: env.orgA, type: event.type, version: event.version, payload: event.schema.parse(payload) }),
    };
    return fn(e, { userId, scope: { kind: "all" } });
  });
const field = (over: Partial<FieldDisconnectionInput> & { accountId: string }) =>
  asOwner((e, v) => recordFieldDisconnection(e, v, { id: randomUUID(), dial: 140, occurredAt: at("2025-03-10"), reason: "Non-payment", turnOffFeeChargeItemCode: "turn_off", ...over }));

async function account(readings: [string, number][] = HISTORY) {
  const routeId = (await env.admin.hierarchy.createRoute({ code: `R-${randomUUID().slice(0, 6)}`, name: "Route" })).id;
  const customer = await env.admin.accounts.customers.create({ type: "person", name: `Holder ${randomUUID().slice(0, 6)}` });
  const acct = await env.admin.accounts.create({ customerId: customer.id, categoryId: env.categoryId });
  await env.admin.accounts.activate({ accountId: acct.id, reason: "Test", override: true });
  const sp = await env.admin.accounts.servicePoints.create({ accountId: acct.id, address: "Plot 1", schemeId, routeId, connectionStatus: "CONNECTED" });
  const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
  await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: sp.id, installedAt: at("2024-12-01"), initialReading: { value: 100 } });
  for (const [date, value] of readings) await env.admin.metering.readings.record({ meterId: meter.id, value, readAt: at(date), source: "technician" });
  return { accountId: acct.id, servicePointId: sp.id, meterId: meter.id };
}

const count = async (query: ReturnType<typeof sql>) => Number((await env.rows<{ n: string }>(query))[0]!.n);
const docs = (accountId: string) => count(sql`select count(*)::text n from billing.document where account_id = ${accountId}`);
const finalDocs = (accountId: string) => count(sql`select count(*)::text n from billing.document where account_id = ${accountId} and final_bill`);
const pendingRows = (accountId: string) => count(sql`select count(*)::text n from billing.final_bill_pending where account_id = ${accountId}`);
const exceptionOf = async (pendingId: string) => (await env.rows<{ status: string; type: string; owner_user_id: string | null; raised_at: Date }>(sql`select status, type, owner_user_id, raised_at from kernel.exception where dedupe_key = ${`final_pending:${pendingId}`}`))[0];
const serviceStatus = async (accountId: string) => (await env.admin.accounts.get({ id: accountId })).serviceStatus;

beforeAll(async () => {
  env = await setupBillingEnv({ metering: true });
  schemeId = (await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" })).id;
  const current = (await env.admin.config.list()).find((s) => s.key === "billing.policy");
  await env.admin.config.set({ key: "billing.policy", value: { ...(current?.value as object), usageInvoiceTypeCode: "water_bill" }, expectedVersion: current?.version ?? 0 });
  const fee = await env.admin.tariffs.chargeItems.create({ code: "turn_off", name: "Turn-off fee", type: "fee", amount: 50_000n });
  await env.admin.tariffs.chargeItems.addAmountVersion({ chargeItemId: fee.id, amount: 50_000n, effectiveFrom: "2020-01-01" });
});
afterAll(() => env?.t.stop());

describe("billing.finalBill setting", () => {
  it("defaults to immediate, is versioned and refuses another value", async () => {
    const row = (await env.admin.config.list()).find((s) => s.key === "billing.finalBill");
    expect(row?.value).toEqual({ timing: "immediate", turnOffFeeChargeItemCode: null });
    await expect(env.admin.config.set({ key: "billing.finalBill", value: { timing: "never" }, expectedVersion: row?.version ?? 0 })).rejects.toBeTruthy();
    await setTiming("review");
    const history = await env.admin.config.history({ key: "billing.finalBill" });
    expect(history.length).toBeGreaterThanOrEqual(1);
    await setTiming("immediate");
  });
});

describe("immediate timing", () => {
  it("bills at once through the atomic path and a retry changes nothing", async () => {
    const a = await account();
    const id = randomUUID();
    const first = await field({ id, accountId: a.accountId });
    expect(first).toMatchObject({ outcome: "billed", replayed: false, pending: null });
    expect(first.finalBillDocumentId).toBeTruthy();
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
    const before = { docs: await docs(a.accountId), rows: await pendingRows(a.accountId) };
    const again = await field({ id, accountId: a.accountId });
    expect(again).toMatchObject({ outcome: "billed", replayed: true });
    expect({ docs: await docs(a.accountId), rows: await pendingRows(a.accountId) }).toEqual(before);
    expect(await finalDocs(a.accountId)).toBe(1);
  });

  it("a rejected reading still disconnects and queues the bill (reading_blocked)", async () => {
    const a = await account();
    const done = await field({ accountId: a.accountId, dial: 90 });
    expect(done).toMatchObject({ outcome: "pending", pending: { status: "pending", reason: "reading_blocked", dial: 90 } });
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
    expect(await docs(a.accountId)).toBe(0);
    // The flagged reading is kept as Metering's record.
    expect(await count(sql`select count(*)::text n from metering.reading where service_point_id = ${a.servicePointId} and purpose = 'final'`)).toBe(1);
    const ex = await exceptionOf(done.pending!.id);
    expect(ex).toMatchObject({ status: expect.not.stringMatching(/resolved/), type: "FINAL_BILL_PENDING", owner_user_id: env.members.admin.userId });
  });

  it("a held bill (a second final bill for the month) still disconnects and queues it (held_bill)", async () => {
    const a = await account();
    // The month is already billed by a cycle-style usage bill.
    await env.admin.billing.invoices.issueUsage(env.usage(a.accountId, { period: "2025-03", reading: { dial: 140 }, readings: [{ period: "2025-02", kind: "actual", dial: 130 }], categoryId: env.categoryId }));
    const done = await field({ accountId: a.accountId });
    expect(done.outcome).toBe("pending");
    expect(done.pending).toMatchObject({ reason: "held_bill", data: { heldCode: "DUPLICATE_PERIOD" } });
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
    expect(await finalDocs(a.accountId)).toBe(0);
  });

  it("no dial queues the bill (no_dial)", async () => {
    const a = await account();
    const done = await field({ accountId: a.accountId, dial: undefined });
    expect(done.pending).toMatchObject({ reason: "no_dial", dial: null });
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
  });
});

describe("review timing and the queue", () => {
  it("queues the item, retries change nothing, issue bills once and resolves the exception", async () => {
    await setTiming("review");
    const a = await account();
    const id = randomUUID();
    const first = await field({ id, accountId: a.accountId });
    expect(first).toMatchObject({ outcome: "pending", replayed: false, pending: { reason: "review_mode", status: "pending", dial: 140, period: "2025-03" } });
    const pendingId = first.pending!.id;
    expect(await docs(a.accountId)).toBe(0);
    expect(await serviceStatus(a.accountId)).toBe("DISCONNECTED");
    expect((await exceptionOf(pendingId))?.status).not.toBe("resolved");

    const retry = await field({ id, accountId: a.accountId });
    expect(retry).toMatchObject({ outcome: "pending", replayed: true });
    expect(await pendingRows(a.accountId)).toBe(1);
    expect(await count(sql`select count(*)::text n from kernel.exception where dedupe_key = ${`final_pending:${pendingId}`}`)).toBe(1);

    const list = await env.admin.billing.finalBills.list({ status: "pending", period: "2025-03" });
    expect(list.map((i) => i.id)).toContain(pendingId);
    expect((await env.admin.billing.finalBills.get({ id: pendingId })).status).toBe("pending");

    await setTiming("immediate");
    const issued = await env.admin.billing.finalBills.issue({ id: pendingId });
    expect(issued).toMatchObject({ replayed: false, item: { status: "issued" } });
    expect(issued.documentId).toBeTruthy();
    expect(await finalDocs(a.accountId)).toBe(1);
    expect((await exceptionOf(pendingId))?.status).toBe("resolved");
    // 10 units + standing + the turn-off fee, like the atomic path.
    const total = (await env.rows<{ total: string }>(sql`select total::text from billing.document where id = ${issued.documentId!}`))[0]!.total;
    expect(total).toBe(String(6n * 8250n + 4n * 9600n + 15_000n + 50_000n));

    const again = await env.admin.billing.finalBills.issue({ id: pendingId });
    expect(again).toMatchObject({ replayed: true });
    expect(await finalDocs(a.accountId)).toBe(1);
    await expectCode(env.admin.billing.finalBills.skip({ id: pendingId, reason: "late" }), "PRECONDITION_FAILED", /issued/);
    // The field retry after issue still changes nothing.
    await field({ id, accountId: a.accountId });
    expect(await finalDocs(a.accountId)).toBe(1);
    expect(await pendingRows(a.accountId)).toBe(2);
  });

  it("issues with a corrected dial after a blocked reading", async () => {
    const a = await account();
    const done = await field({ accountId: a.accountId, dial: 90 });
    const issued = await env.admin.billing.finalBills.issue({ id: done.pending!.id, dial: 140 });
    expect(issued.item.status).toBe("issued");
    expect(await finalDocs(a.accountId)).toBe(1);
  });

  it("skips with a reason (required), replays, and then cannot be issued", async () => {
    await setTiming("review");
    const a = await account();
    const done = await field({ accountId: a.accountId });
    await setTiming("immediate");
    const id = done.pending!.id;
    await expect(env.admin.billing.finalBills.skip({ id, reason: " " })).rejects.toBeTruthy();
    const skipped = await env.admin.billing.finalBills.skip({ id, reason: "Customer moved out; billed on the closing statement" });
    expect(skipped).toMatchObject({ replayed: false, item: { status: "skipped" } });
    expect(await env.admin.billing.finalBills.skip({ id, reason: "again" })).toMatchObject({ replayed: true });
    expect((await exceptionOf(id))?.status).toBe("resolved");
    await expectCode(env.admin.billing.finalBills.issue({ id }), "PRECONDITION_FAILED", /skipped/);
    expect(await finalDocs(a.accountId)).toBe(0);
  });

  it("needs billing:run to issue or skip and hides items from other organizations", async () => {
    await setTiming("review");
    const a = await account();
    const done = await field({ accountId: a.accountId });
    await setTiming("immediate");
    await expectCode(env.clerk().billing.finalBills.issue({ id: done.pending!.id }), "FORBIDDEN");
    await expectCode(env.clerk().billing.finalBills.skip({ id: done.pending!.id, reason: "x" }), "FORBIDDEN");
    await expect(env.clerk().billing.finalBills.list({})).resolves.toBeTruthy();
    await expectCode(env.outsider().billing.finalBills.get({ id: done.pending!.id }), "NOT_FOUND");
  });
});

describe("reconnection", () => {
  it("supersedes a pending final bill in the same period: the fee posts once as a one-off, the exception resolves", async () => {
    await setTiming("review");
    const a = await account();
    const done = await field({ accountId: a.accountId, occurredAt: new Date() });
    await setTiming("immediate");
    const pendingId = done.pending!.id;
    const rid = randomUUID();
    const result = await env.admin.billing.disconnections.reconnect({ id: rid, accountId: a.accountId, dial: 140, reason: "Paid" });
    expect(result).toMatchObject({ outcome: "reconnected", supersededFinalBill: pendingId, turnOffFee: { outcome: "posted" } });
    expect(await serviceStatus(a.accountId)).toBe("CONNECTED");
    expect((await env.admin.billing.finalBills.get({ id: pendingId })).status).toBe("superseded");
    expect((await exceptionOf(pendingId))?.status).toBe("resolved");
    expect(await finalDocs(a.accountId)).toBe(0);
    const fees = await env.rows<{ total: string }>(sql`select total::text from billing.document where account_id = ${a.accountId} and idempotency_key = ${`turnoff-fee:${done.pending!.disconnectionEventId}`}`);
    expect(fees).toEqual([{ total: "50000" }]);
    // A retry of the reconnection repeats nothing.
    const again = await env.admin.billing.disconnections.reconnect({ id: rid, accountId: a.accountId, dial: 140, reason: "Paid" });
    expect(again).toMatchObject({ replayed: true, supersededFinalBill: pendingId });
    expect(await docs(a.accountId)).toBe(1);
    await expectCode(env.admin.billing.finalBills.issue({ id: pendingId }), "PRECONDITION_FAILED", /superseded/);
  });

  it("a moved dial on supersede still opens the illegal-consumption case", async () => {
    await setTiming("review");
    const a = await account();
    await field({ accountId: a.accountId, occurredAt: new Date() });
    await setTiming("immediate");
    const result = await env.admin.billing.disconnections.reconnect({ id: randomUUID(), accountId: a.accountId, dial: 155, reason: "Paid" });
    expect(result).toMatchObject({ outcome: "reconnected_suspected_illegal_consumption", movedBy: 15 });
  });

  it("after the final bill was issued, reconnect starts from the final dial as before", async () => {
    const a = await account();
    await field({ accountId: a.accountId, occurredAt: new Date() });
    const result = await env.admin.billing.disconnections.reconnect({ id: randomUUID(), accountId: a.accountId, dial: 140, reason: "Paid" });
    expect(result).toMatchObject({ outcome: "reconnected", finalDial: 140, supersededFinalBill: null });
  });

  it("a pending item from an earlier period refuses the office reconnect but not the field one", async () => {
    await setTiming("review");
    const a = await account();
    const done = await field({ accountId: a.accountId });
    await setTiming("immediate");
    await expectCode(env.admin.billing.disconnections.reconnect({ id: randomUUID(), accountId: a.accountId, dial: 140, reason: "Paid" }), "PRECONDITION_FAILED", /still pending/);
    const result = await asOwner((e, v) => recordFieldReconnection(e, v, { id: randomUUID(), accountId: a.accountId, dial: 140, reason: "Paid" }));
    expect(result).toMatchObject({ supersededFinalBill: null });
    expect(await serviceStatus(a.accountId)).toBe("CONNECTED");
    expect((await env.admin.billing.finalBills.get({ id: done.pending!.id })).status).toBe("pending");
  });
});

describe("Metering not licensed", () => {
  it("works from the dial and history the caller gives (immediate and review)", async () => {
    const plain = await setupBillingEnv();
    try {
      const current = (await plain.admin.config.list()).find((s) => s.key === "billing.policy");
      await plain.admin.config.set({ key: "billing.policy", value: { ...(current?.value as object), usageInvoiceTypeCode: "water_bill" }, expectedVersion: current?.version ?? 0 });
      const make = async () => {
        const customer = await plain.admin.accounts.customers.create({ type: "person", name: `H ${randomUUID().slice(0, 6)}` });
        const acct = await plain.admin.accounts.create({ customerId: customer.id, categoryId: plain.categoryId });
        await plain.admin.accounts.activate({ accountId: acct.id, reason: "Test", override: true });
        return acct.id;
      };
      const run = <T>(fn: (e: UserActionEnv, v: { userId: string; scope: { kind: "all" } }) => Promise<T>) =>
        withTenant(plain.pool.db, plain.orgA, (tx) => {
          const userId = plain.members.admin.userId;
          const e: UserActionEnv = {
            tx,
            organizationId: plain.orgA,
            actor: { userId },
            source: "api",
            audit: (note) => recordAudit(tx, { ...note, organizationId: plain.orgA, source: "api", actorUserId: userId, actorLabel: "Test" }),
            publish: (event, payload) => enqueueEvent(tx, { organizationId: plain.orgA, type: event.type, version: event.version, payload: event.schema.parse(payload) }),
          };
          return fn(e, { userId, scope: { kind: "all" } });
        });
      const input = (accountId: string) => ({ id: randomUUID(), accountId, dial: 120, occurredAt: at("2025-03-10"), reason: "Request", readings: [{ period: "2025-02", kind: "actual" as const, dial: 110 }] });
      const first = await make();
      const billed = await run((e, v) => recordFieldDisconnection(e, v, input(first)));
      expect(billed.outcome).toBe("billed");

      const current2 = (await plain.admin.config.list()).find((s) => s.key === "billing.finalBill");
      await plain.admin.config.set({ key: "billing.finalBill", value: { timing: "review" }, expectedVersion: current2?.version ?? 0 });
      const second = await make();
      const waiting = await run((e, v) => recordFieldDisconnection(e, v, input(second)));
      expect(waiting).toMatchObject({ outcome: "pending", pending: { reason: "review_mode", readingId: null } });
    } finally {
      await plain.t.stop();
    }
  });
});

describe("standing charges for the months with no document (B-12, C-04)", () => {
  /** The months the final bill charged standing for, from its lines. */
  const standingMonths = async (documentId: string) =>
    (await env.rows<{ f: string }>(sql`select to_char(service_from, 'YYYY-MM') f from billing.document_line where document_id = ${documentId} and calculation->>'code' = 'STANDING' order by service_from`)).map((r) => r.f);
  /** The fixtures activate "now"; move the log back so the account was active from the date given. */
  const backdate = (accountId: string, kind: string, day: string) =>
    env.rows(sql`update accounts.account_command set occurred_at = ${at(day).toISOString()}::timestamptz
                  where id = (select id from accounts.account_command where account_id = ${accountId} and kind = ${kind} order by occurred_at desc, id limit 1)`);
  const openedOn = (accountId: string, day: string) => env.rows(sql`update accounts.account set opened_at = ${at(day).toISOString()}::timestamptz where id = ${accountId}`);
  const BASE: [string, number][] = [["2024-12-31", 105], ["2025-01-31", 115]];
  const finalOf = async (accountId: string) => {
    const r = await field({ accountId, occurredAt: at("2025-05-10"), dial: 140 });
    expect(r.outcome).toBe("billed");
    return r.finalBillDocumentId!;
  };

  it("an account active the whole span pays standing for every month (as before)", async () => {
    await setTiming("immediate");
    const a = await account(BASE);
    await openedOn(a.accountId, "2024-11-01");
    await backdate(a.accountId, "activate", "2024-11-15");
    expect(await standingMonths(await finalOf(a.accountId))).toEqual(["2025-02", "2025-03", "2025-04", "2025-05"]);
  });

  it("months before activation get no standing line; the activation month does; the final month always bills in full", async () => {
    const a = await account(BASE);
    await openedOn(a.accountId, "2025-01-20");
    await backdate(a.accountId, "activate", "2025-03-15");
    expect(await standingMonths(await finalOf(a.accountId))).toEqual(["2025-03", "2025-04", "2025-05"]);
  });

  it("a disconnected stretch gets none: the months wholly disconnected are skipped, the months partly active are not", async () => {
    const a = await account(BASE);
    await openedOn(a.accountId, "2024-11-01");
    await backdate(a.accountId, "activate", "2024-11-15");
    await env.admin.accounts.disconnectService({ accountId: a.accountId, reason: "Non-payment" });
    await backdate(a.accountId, "disconnect_service", "2025-02-10");
    await env.admin.accounts.reconnectService({ accountId: a.accountId, reason: "Paid" });
    await backdate(a.accountId, "reconnect_service", "2025-04-05");
    expect(await standingMonths(await finalOf(a.accountId))).toEqual(["2025-02", "2025-04", "2025-05"]);
  });

  it("a dormant stretch gets none", async () => {
    const a = await account(BASE);
    await openedOn(a.accountId, "2024-11-01");
    await backdate(a.accountId, "activate", "2024-11-15");
    await env.admin.accounts.makeDormant({ accountId: a.accountId, reason: "Empty" });
    await backdate(a.accountId, "make_dormant", "2025-02-05");
    await env.admin.accounts.reactivate({ accountId: a.accountId, reason: "Back" });
    await backdate(a.accountId, "reactivate", "2025-04-20");
    expect(await standingMonths(await finalOf(a.accountId))).toEqual(["2025-02", "2025-04", "2025-05"]);
  });

  it("the pending final bill prices the same way", async () => {
    await setTiming("review");
    try {
      const a = await account(BASE);
      await openedOn(a.accountId, "2025-01-20");
      await backdate(a.accountId, "activate", "2025-03-15");
      const waiting = await field({ accountId: a.accountId, occurredAt: at("2025-05-10"), dial: 140 });
      expect(waiting.outcome).toBe("pending");
      const issued = await env.admin.billing.finalBills.issue({ id: waiting.pending!.id });
      expect(await standingMonths(issued.documentId!)).toEqual(["2025-03", "2025-04", "2025-05"]);
    } finally {
      await setTiming("immediate");
    }
  });
});
