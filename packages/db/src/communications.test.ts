import { MESSAGE_STATES, canMoveMessage } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transaction } from "./client";
import { fallbackQueue, message, optOut, providerReceipt, walletLedger } from "./schema";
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

const msg = (org: string, over: Partial<typeof message.$inferInsert> = {}) => ({
  organizationId: org,
  channel: "sms" as const,
  purpose: "invoice" as const,
  subjectType: "invoice",
  subjectRef: randomUUID(),
  recipient: "254700000001",
  templateKey: "billing.invoice_issued",
  language: "en",
  body: "Your bill is ready",
  ...over,
});

async function newMessage(org: string = tenants.a.id, over: Partial<typeof message.$inferInsert> = {}) {
  return withTenant(t.app, org, async (tx) => (await tx.insert(message).values(msg(org, over)).returning())[0]!);
}

describe("communications.message (N-01)", () => {
  it("is unique per organization on subject, channel and purpose, and only there", async () => {
    const first = await newMessage();
    const same = { subjectType: first.subjectType, subjectRef: first.subjectRef };
    await expect(asA((tx) => tx.insert(message).values(msg(tenants.a.id, same)))).rejects.toMatchObject(pgError(/message_dedupe_unique|duplicate key/));
    // Another channel or purpose, or another organization, is a different message.
    await asA((tx) => tx.insert(message).values(msg(tenants.a.id, { ...same, channel: "email" })));
    await asA((tx) => tx.insert(message).values(msg(tenants.a.id, { ...same, purpose: "reminder" })));
    await asB((tx) => tx.insert(message).values(msg(tenants.b.id, same)));
    // A replay with ON CONFLICT DO NOTHING inserts nothing.
    const replay = await asA((tx) => tx.insert(message).values(msg(tenants.a.id, same)).onConflictDoNothing().returning());
    expect(replay).toEqual([]);
  });

  it("starts queued with no attempts, keeps a bigint cost, and refuses DELETE and TRUNCATE", async () => {
    const row = await newMessage();
    expect(row).toMatchObject({ status: "queued", attempts: 0, cost: null });
    await asA((tx) => tx.execute(sql`update communications.message set cost = 80, currency = 'KES' where id = ${row.id}`));
    await expect(asA((tx) => tx.execute(sql`update communications.message set cost = 80, currency = null where id = ${row.id}`))).rejects.toMatchObject(pgError(/message_cost_currency/));
    await expect(asA((tx) => tx.execute(sql`delete from communications.message where id = ${row.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`truncate communications.message`))).rejects.toMatchObject(pgError(/permission denied/));
  });

  it("lets only delivery columns change; identity columns are fixed", async () => {
    const row = await newMessage();
    await asA((tx) => tx.execute(sql`update communications.message set status = 'submitted', attempts = 1, provider = 'p', provider_reference = ${`ref-${row.id}`}, submitted_at = now(), updated_at = now() where id = ${row.id}`));
    for (const column of ["body = 'changed'", "recipient = '254711111111'", "subject_ref = 'x'", "template_key = 'x'", "organization_id = organization_id"]) {
      await expect(asA((tx) => tx.execute(sql.raw(`update communications.message set ${column} where id = '${row.id}'`)))).rejects.toMatchObject(pgError(/permission denied/));
    }
  });

  it("follows the move table (kept in step with shared-types) and a unique provider reference", async () => {
    const list = sql.raw(`array[${MESSAGE_STATES.map((s) => `'${s}'`).join(", ")}]::text[]`);
    const rows = await t.admin.execute<{ from: string; to: string; ok: boolean }>(
      sql`select f as "from", s as "to", communications.is_valid_message_move(f, s) as ok from unnest(${list}) as f cross join unnest(${list}) as s`,
    );
    expect(rows).toHaveLength(MESSAGE_STATES.length ** 2);
    for (const r of rows) expect({ from: r.from, to: r.to, ok: r.ok }).toEqual({ from: r.from, to: r.to, ok: canMoveMessage(r.from as never, r.to as never) });

    const row = await newMessage();
    await expect(asA((tx) => tx.execute(sql`update communications.message set status = 'delivered' where id = ${row.id}`))).rejects.toMatchObject(pgError(/cannot move from queued to delivered/));
    await asA((tx) => tx.execute(sql`update communications.message set status = 'submitted', provider = 'p', provider_reference = ${`same-${row.id}`} where id = ${row.id}`));
    await asA((tx) => tx.execute(sql`update communications.message set status = 'delivered' where id = ${row.id}`));
    await expect(asA((tx) => tx.execute(sql`update communications.message set status = 'failed' where id = ${row.id}`))).rejects.toMatchObject(pgError(/cannot move from delivered to failed/));
    const other = await newMessage();
    await expect(asA((tx) => tx.execute(sql`update communications.message set provider = 'p', provider_reference = ${`same-${row.id}`} where id = ${other.id}`))).rejects.toMatchObject(pgError(/message_provider_reference_unique|duplicate key/));
  });
});

describe("communications.provider_receipt (N-02)", () => {
  it("is append-only, deduplicated per provider key, and tied to a message of the same organization", async () => {
    const row = await newMessage();
    const receipt = { organizationId: tenants.a.id, messageId: row.id, provider: "p", outcome: "delivered", payload: { raw: true }, dedupeKey: "cb-1" };
    await asA((tx) => tx.insert(providerReceipt).values(receipt));
    await expect(asA((tx) => tx.insert(providerReceipt).values(receipt))).rejects.toMatchObject(pgError(/provider_receipt_dedupe_unique|duplicate key/));
    await expect(asA((tx) => tx.insert(providerReceipt).values({ ...receipt, dedupeKey: "cb-2", outcome: "weird" }))).rejects.toMatchObject(pgError(/provider_receipt_outcome_valid/));
    await expect(asA((tx) => tx.execute(sql`update communications.provider_receipt set outcome = 'failed' where message_id = ${row.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from communications.provider_receipt where message_id = ${row.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    // Tenant B cannot attach a receipt to A's message.
    await expect(asB((tx) => tx.insert(providerReceipt).values({ ...receipt, organizationId: tenants.b.id, dedupeKey: "cb-3" }))).rejects.toMatchObject(pgError(/provider_receipt_message_fk|foreign key/));
  });
});

describe("communications.wallet_ledger (N-05)", () => {
  const entry = (over: Partial<typeof walletLedger.$inferInsert> = {}) => ({ organizationId: tenants.a.id, kind: "top_up" as const, amount: 10_000n, currency: "KES", ...over });

  it("is append-only with signed bigint amounts, one charge per message and a computed balance", async () => {
    const row = await newMessage();
    await asA((tx) => tx.insert(walletLedger).values(entry({ reference: `mp-${row.id}` })));
    await asA((tx) => tx.insert(walletLedger).values(entry({ kind: "charge", amount: -80n, messageId: row.id })));
    await expect(asA((tx) => tx.insert(walletLedger).values(entry({ kind: "charge", amount: -80n, messageId: row.id })))).rejects.toMatchObject(pgError(/wallet_ledger_message_kind_unique|duplicate key/));
    await expect(asA((tx) => tx.insert(walletLedger).values(entry({ reference: `mp-${row.id}` })))).rejects.toMatchObject(pgError(/wallet_ledger_reference_unique|duplicate key/));
    await expect(asA((tx) => tx.insert(walletLedger).values(entry({ kind: "charge", amount: 80n })))).rejects.toMatchObject(pgError(/wallet_ledger_sign/));
    await expect(asA((tx) => tx.insert(walletLedger).values(entry({ amount: -5n })))).rejects.toMatchObject(pgError(/wallet_ledger_sign/));
    await expect(asA((tx) => tx.insert(walletLedger).values(entry({ kind: "adjustment", amount: 0n })))).rejects.toMatchObject(pgError(/wallet_ledger_amount_nonzero/));
    await expect(asA((tx) => tx.insert(walletLedger).values(entry({ currency: "kes" })))).rejects.toMatchObject(pgError(/wallet_ledger_currency_valid/));
    await expect(asA((tx) => tx.execute(sql`update communications.wallet_ledger set amount = 1`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from communications.wallet_ledger`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`truncate communications.wallet_ledger`))).rejects.toMatchObject(pgError(/permission denied/));
    // The balance is only ever a sum; no column holds it.
    const columns = await t.admin.execute<{ column_name: string }>(sql`select column_name from information_schema.columns where table_schema = 'communications' and column_name ilike '%balance%'`);
    expect(columns).toEqual([]);
  });
});

describe("communications.fallback_queue and opt_out (N-04)", () => {
  it("lists one open entry per subject and purpose, resolves by column-limited update, never deletes", async () => {
    const base = { organizationId: tenants.a.id, subjectType: "account", subjectRef: randomUUID(), purpose: "invoice" as const, reason: "no_phone" as const, route: "print" as const };
    const [first] = await asA((tx) => tx.insert(fallbackQueue).values(base).returning());
    await expect(asA((tx) => tx.insert(fallbackQueue).values(base))).rejects.toMatchObject(pgError(/fallback_queue_open_unique|duplicate key/));
    await expect(asA((tx) => tx.execute(sql`update communications.fallback_queue set resolved_at = now() where id = ${first!.id}`))).rejects.toMatchObject(pgError(/fallback_queue_resolved_together/));
    await expect(asA((tx) => tx.execute(sql`update communications.fallback_queue set reason = 'opted_out' where id = ${first!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await asA((tx) => tx.execute(sql`update communications.fallback_queue set resolved_at = now(), resolution = 'printed' where id = ${first!.id}`));
    await asA((tx) => tx.insert(fallbackQueue).values(base));
    await expect(asA((tx) => tx.execute(sql`delete from communications.fallback_queue`))).rejects.toMatchObject(pgError(/permission denied/));
  });

  it("allows one active opt-out per channel and address, lifted rather than deleted", async () => {
    const row = { organizationId: tenants.a.id, channel: "sms" as const, address: `254${randomUUID().replace(/\D/g, "").slice(0, 9)}` };
    await asA((tx) => tx.insert(optOut).values(row));
    await expect(asA((tx) => tx.insert(optOut).values(row))).rejects.toMatchObject(pgError(/opt_out_active_unique|duplicate key/));
    await asA((tx) => tx.execute(sql`update communications.opt_out set lifted_at = now() where address = ${row.address}`));
    await asA((tx) => tx.insert(optOut).values(row));
    await expect(asA((tx) => tx.execute(sql`delete from communications.opt_out`))).rejects.toMatchObject(pgError(/permission denied/));
  });
});

describe("row-level security", () => {
  it("shows each tenant only its own rows, refuses another tenant's insert, and fails closed with no tenant", async () => {
    const a = await newMessage(tenants.a.id);
    const b = await newMessage(tenants.b.id);
    const seenByA = (await asA((tx) => tx.select({ id: message.id }).from(message))).map((r) => r.id);
    expect(seenByA).toContain(a.id);
    expect(seenByA).not.toContain(b.id);
    await expect(asA((tx) => tx.insert(message).values(msg(tenants.b.id)))).rejects.toMatchObject(pgError(/row-level security/));
    expect(await t.app.select().from(message)).toEqual([]);
    // Every table in the schema has RLS enabled and a policy.
    const unprotected = await t.admin.execute<{ relname: string }>(sql`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'communications' and c.relkind = 'r' and (not c.relrowsecurity or not exists (select 1 from pg_policy p where p.polrelid = c.oid))`);
    expect(unprotected).toEqual([]);
  });
});
