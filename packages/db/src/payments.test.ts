import { PAYMENT_STATES, canMovePayment } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transaction } from "./client";
import { callbackInbox, callbackResult, paymentEvent, paymentTransition, providerCredential } from "./schema";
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

const event = (org: string, over: Partial<typeof paymentEvent.$inferInsert> = {}) => ({
  organizationId: org,
  channel: "mpesa_c2b" as const,
  providerReference: `QX${randomUUID().slice(0, 8)}`,
  amount: 150_000n,
  currency: "KES",
  payload: { raw: true },
  occurredAt: new Date(),
  ...over,
});

const step = (org: string, eventId: string, n: number, from: (typeof PAYMENT_STATES)[number] | null, to: (typeof PAYMENT_STATES)[number], over: Partial<typeof paymentTransition.$inferInsert> = {}) => ({
  organizationId: org,
  paymentEventId: eventId,
  step: n,
  fromState: from,
  toState: to,
  source: "system" as const,
  ...over,
});

async function newEvent(org = tenants.a.id) {
  return withTenant(t.app, org, async (tx) => {
    const [row] = await tx.insert(paymentEvent).values(event(org)).returning();
    await tx.insert(paymentTransition).values(step(org, row!.id, 1, null, "received"));
    return row!;
  });
}

describe("payments.payment_event (P-02)", () => {
  it("keeps the raw payload and bigint amount, and refuses UPDATE and DELETE for the app role", async () => {
    const row = await newEvent();
    expect(row.amount).toBe(150_000n);
    await expect(asA((tx) => tx.execute(sql`update payments.payment_event set amount = 1 where id = ${row.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from payments.payment_event where id = ${row.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`truncate payments.payment_event`))).rejects.toMatchObject(pgError(/permission denied/));
  });

  it("allows one original per organization, channel and reference, and any number of marked repeats", async () => {
    const original = await newEvent();
    await expect(asA((tx) => tx.insert(paymentEvent).values(event(tenants.a.id, { providerReference: original.providerReference })))).rejects.toMatchObject(pgError(/payment_event_reference_unique|duplicate key/));
    await asA((tx) => tx.insert(paymentEvent).values(event(tenants.a.id, { providerReference: original.providerReference, duplicateOfEventId: original.id })));
    // The same reference on another channel, or in another organization, is a different payment.
    await asA((tx) => tx.insert(paymentEvent).values(event(tenants.a.id, { providerReference: original.providerReference, channel: "bank" })));
    await asB((tx) => tx.insert(paymentEvent).values(event(tenants.b.id, { providerReference: original.providerReference })));
  });

  it("refuses a non-positive amount, a bad currency and an untrimmed reference", async () => {
    await expect(asA((tx) => tx.insert(paymentEvent).values(event(tenants.a.id, { amount: 0n })))).rejects.toMatchObject(pgError(/payment_event_amount_positive/));
    await expect(asA((tx) => tx.insert(paymentEvent).values(event(tenants.a.id, { currency: "kes" })))).rejects.toMatchObject(pgError(/payment_event_currency_valid/));
    await expect(asA((tx) => tx.insert(paymentEvent).values(event(tenants.a.id, { providerReference: " QX1 " })))).rejects.toMatchObject(pgError(/payment_event_reference_present/));
  });
});

describe("payments.payment_transition (P-05)", () => {
  it("follows the move table and refuses UPDATE and DELETE", async () => {
    const row = await newEvent();
    await asA((tx) => tx.insert(paymentTransition).values(step(tenants.a.id, row.id, 2, "received", "unmatched")));
    await expect(asA((tx) => tx.insert(paymentTransition).values(step(tenants.a.id, row.id, 3, "unmatched", "allocated", { accountId: randomUUID(), transactionId: randomUUID() })))).rejects.toMatchObject(pgError(/cannot move from unmatched to allocated/));
    await expect(asA((tx) => tx.execute(sql`update payments.payment_transition set reason = 'x' where payment_event_id = ${row.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from payments.payment_transition where payment_event_id = ${row.id}`))).rejects.toMatchObject(pgError(/permission denied/));
  });

  it("starts only in a first state, with no gaps and from the state the last row ended in", async () => {
    const [row] = await asA((tx) => tx.insert(paymentEvent).values(event(tenants.a.id)).returning());
    await expect(asA((tx) => tx.insert(paymentTransition).values(step(tenants.a.id, row!.id, 1, null, "matched", { accountId: randomUUID() })))).rejects.toMatchObject(pgError(/cannot start in matched/));
    await asA((tx) => tx.insert(paymentTransition).values(step(tenants.a.id, row!.id, 1, null, "received")));
    await expect(asA((tx) => tx.insert(paymentTransition).values(step(tenants.a.id, row!.id, 3, "received", "unmatched")))).rejects.toMatchObject(pgError(/has no step 2/));
    await expect(asA((tx) => tx.insert(paymentTransition).values(step(tenants.a.id, row!.id, 2, "pending", "received")))).rejects.toMatchObject(pgError(/is received and cannot move from pending/));
    await expect(asA((tx) => tx.insert(paymentTransition).values(step(tenants.a.id, row!.id, 1, null, "received")))).rejects.toMatchObject(pgError(/payment_transition_step_unique|duplicate key/));
  });

  it("requires an account to be matched and a transaction to be allocated", async () => {
    const row = await newEvent();
    await expect(asA((tx) => tx.insert(paymentTransition).values(step(tenants.a.id, row.id, 2, "received", "matched")))).rejects.toMatchObject(pgError(/payment_transition_matched_has_account/));
    const accountId = randomUUID();
    await asA((tx) => tx.insert(paymentTransition).values(step(tenants.a.id, row.id, 2, "received", "matched", { accountId })));
    await expect(asA((tx) => tx.insert(paymentTransition).values(step(tenants.a.id, row.id, 3, "matched", "allocated", { accountId })))).rejects.toMatchObject(pgError(/payment_transition_allocated_has_transaction/));
  });

  it("agrees with the shared-types move table for every pair of states", async () => {
    const rows = await t.admin.execute<{ from: string | null; to: string; ok: boolean }>(
      sql`select f as "from", s as "to", payments.is_valid_move(f, s) as ok from unnest(array[null, ${sql.join(PAYMENT_STATES.map((s) => sql`${s}`), sql`, `)}]::text[]) as f cross join unnest(${sql`array[${sql.join(PAYMENT_STATES.map((s) => sql`${s}`), sql`, `)}]::text[]`}) as s`,
    );
    expect(rows).toHaveLength((PAYMENT_STATES.length + 1) * PAYMENT_STATES.length);
    for (const r of rows) expect(r.ok, `${r.from} -> ${r.to}`).toBe(canMovePayment(r.from as never, r.to as never));
  });

  it("keeps provider credentials, the callback inbox and its results insert-only, per tenant, one row per dedupe key (P6-4)", async () => {
    const org = tenants.a.id;
    const credential = { organizationId: org, provider: "bank" as const, version: 1, ciphertext: "v1.a.b.c.d", masked: { apiKey: "••••1234" } };
    const inbox = { organizationId: org, provider: "mpesa" as const, kind: "confirmation", dedupeKey: `c2b:${randomUUID()}`, rawBody: "{}" };
    const [c] = await asA((tx) => tx.insert(providerCredential).values(credential).returning());
    const [i] = await asA((tx) => tx.insert(callbackInbox).values(inbox).returning());
    await asA((tx) => tx.insert(callbackResult).values({ organizationId: org, inboxId: i!.id, outcome: "ignored" }));

    await expect(asA((tx) => tx.insert(providerCredential).values(credential))).rejects.toMatchObject(pgError(/duplicate key/));
    await expect(asA((tx) => tx.insert(callbackInbox).values(inbox))).rejects.toMatchObject(pgError(/duplicate key/));
    await expect(asA((tx) => tx.insert(callbackResult).values({ organizationId: org, inboxId: i!.id, outcome: "processed" }))).rejects.toMatchObject(pgError(/duplicate key/));
    for (const table of ["provider_credential", "callback_inbox", "callback_result"]) {
      await expect(asA((tx) => tx.execute(sql`update ${sql.raw(`payments.${table}`)} set organization_id = organization_id`))).rejects.toMatchObject(pgError(/permission denied/));
      await expect(asA((tx) => tx.execute(sql`delete from ${sql.raw(`payments.${table}`)}`))).rejects.toMatchObject(pgError(/permission denied/));
    }
    expect(await asB((tx) => tx.select().from(providerCredential).where(sql`id = ${c!.id}`))).toHaveLength(0);
    expect(await asB((tx) => tx.select().from(callbackInbox).where(sql`id = ${i!.id}`))).toHaveLength(0);
    await expect(asB((tx) => tx.insert(callbackResult).values({ organizationId: tenants.b.id, inboxId: i!.id, outcome: "ignored" }))).rejects.toMatchObject(pgError(/foreign key/));
  });

  it("is invisible across tenants (RLS)", async () => {
    const row = await newEvent();
    expect(await asB((tx) => tx.select().from(paymentEvent).where(sql`id = ${row.id}`))).toHaveLength(0);
    expect(await asB((tx) => tx.select().from(paymentTransition).where(sql`payment_event_id = ${row.id}`))).toHaveLength(0);
    await expect(asB((tx) => tx.insert(paymentTransition).values(step(tenants.b.id, row.id, 2, "received", "unmatched")))).rejects.toMatchObject(pgError(/foreign key|has no step/));
  });
});
