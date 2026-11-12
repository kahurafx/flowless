import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transaction } from "./client";
import { finalBillPending } from "./schema/billing";
import { withTenant } from "./tenant";
import { startTestDatabase, tenants, type TestDatabase } from "./testing";

const pgError = (pattern: RegExp) => ({ cause: { message: expect.stringMatching(pattern) } });

let t: TestDatabase;
beforeAll(async () => {
  t = await startTestDatabase();
});
afterAll(() => t?.stop());

const asA = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app, tenants.a.id, fn);
const org = tenants.a.id;

async function open(tx: Transaction, over: Partial<typeof finalBillPending.$inferInsert> = {}) {
  const id = randomUUID();
  const base = { id, pendingId: id, organizationId: org, event: "pending" as const, accountId: randomUUID(), disconnectionEventId: randomUUID(), period: "2026-03", reason: "review_mode" as const };
  await tx.transaction((s) => s.insert(finalBillPending).values({ ...base, ...over }));
  return { ...base, ...over };
}
const close = (tx: Transaction, h: { id: string; accountId: string; disconnectionEventId: string }, v: Partial<typeof finalBillPending.$inferInsert>) =>
  tx.transaction((s) => s.insert(finalBillPending).values({ organizationId: org, pendingId: h.id, accountId: h.accountId, disconnectionEventId: h.disconnectionEventId, period: "2026-03", event: "superseded", ...v }));

describe("final bill pending log (B-12)", () => {
  it("takes one terminal event and nothing more", async () => {
    await asA(async (tx) => {
      const h = await open(tx);
      await close(tx, h, { event: "skipped", detail: "Customer moved out, nothing to bill" });
      await expect(close(tx, h, { event: "superseded" })).rejects.toMatchObject(pgError(/closed/));
    });
  });

  it("refuses an unknown item, another account and a second item for one disconnection event", async () => {
    await asA(async (tx) => {
      const h = await open(tx);
      await expect(close(tx, { ...h, id: randomUUID() }, {})).rejects.toMatchObject({});
      await expect(close(tx, h, { accountId: randomUUID() })).rejects.toMatchObject(pgError(/account or disconnection/));
      const id = randomUUID();
      await expect(
        tx.transaction((s) => s.insert(finalBillPending).values({ id, pendingId: id, organizationId: org, event: "pending", accountId: h.accountId, disconnectionEventId: h.disconnectionEventId, period: "2026-03", reason: "no_dial" })),
      ).rejects.toMatchObject(pgError(/event_unique/));
    });
  });

  it("checks the shape of each event", async () => {
    await asA(async (tx) => {
      const h = await open(tx);
      await expect(close(tx, h, { event: "skipped", detail: "" })).rejects.toMatchObject(pgError(/skipped_note/));
      await expect(close(tx, h, { event: "issued" })).rejects.toMatchObject(pgError(/document_on_issued/));
      await expect(close(tx, h, { reason: "other" })).rejects.toMatchObject(pgError(/reason_on_pending/));
      await expect(open(tx, { period: "2026-13" })).rejects.toMatchObject(pgError(/period_valid/));
    });
  });

  it("is append-only and tenant-isolated", async () => {
    const h = await asA((tx) => open(tx));
    await expect(asA((tx) => tx.execute(sql`update billing.final_bill_pending set detail = 'x' where id = ${h.id}`))).rejects.toMatchObject({});
    await expect(asA((tx) => tx.execute(sql`delete from billing.final_bill_pending where id = ${h.id}`))).rejects.toMatchObject({});
    const other = await withTenant(t.app, tenants.b.id, (tx) => tx.select().from(finalBillPending));
    expect(other.find((r) => r.id === h.id)).toBeUndefined();
  });
});
