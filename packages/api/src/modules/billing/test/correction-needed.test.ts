import { withTenant } from "@flowless/db";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drainOutbox } from "../../../kernel/events";
import { raiseException } from "../../../kernel/exception-store";
import { consumers } from "../../../wiring";
import { submitCustomerReading } from "../../metering";
import { setupBillingEnv, type BillingEnv } from "./test-support";

// B-14, M-11, M-12: which late readings ask for a correction, and who owns the item (UAT U-415).

let env: BillingEnv;
let schemeId: string;
let dmaId: string;
const at = (iso: string) => new Date(`${iso}T08:00:00Z`);

beforeAll(async () => {
  env = await setupBillingEnv({ metering: true });
  schemeId = (await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" })).id;
  dmaId = (await env.admin.hierarchy.createArea({ level: "dma", code: "D1", name: "DMA", parentId: schemeId })).id;
  const current = (await env.admin.config.list()).find((s) => s.key === "billing.policy");
  await env.admin.config.set({ key: "billing.policy", value: { ...(current?.value as object), usageInvoiceTypeCode: "water_bill" }, expectedVersion: current?.version ?? 0 });
  // One billed account closes everything up to 28 February 2025 (T-03).
  const a = await account();
  await issue(a.accountId);
});
afterAll(() => env?.t.stop());

async function account(kind: "customer" | "bulk" = "customer") {
  const customer = await env.admin.accounts.customers.create({ type: "person", name: `Holder ${randomUUID().slice(0, 6)}` });
  const acct = await env.admin.accounts.create({ customerId: customer.id, categoryId: env.categoryId });
  await env.admin.accounts.activate({ accountId: acct.id, reason: "Test", override: true });
  const sp = await env.admin.accounts.servicePoints.create({ accountId: acct.id, address: "Plot 1", schemeId, connectionStatus: "CONNECTED" });
  const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5, kind, ...(kind === "bulk" ? { dmaId } : {}) })).meter;
  await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: sp.id, installedAt: at("2024-12-01"), initialReading: { value: 100 } });
  await env.admin.metering.readings.record({ meterId: meter.id, value: 110, readAt: at("2025-01-31"), source: "technician" });
  return { accountId: acct.id, meterId: meter.id };
}
const issue = (accountId: string) => env.admin.billing.invoices.issueUsage(env.usage(accountId, { reading: { dial: 130 }, readings: [{ period: "2025-01", kind: "actual", dial: 110 }] }) as never);
const record = (meterId: string, value: number, date: string) => env.admin.metering.readings.record({ meterId, value, readAt: at(date), source: "technician" });
const items = async (accountId: string) => {
  await drainOutbox(env.t.app, consumers);
  return env.rows<{ status: string; owner_user_id: string | null; dedupe_key: string }>(sql`select status, owner_user_id, dedupe_key from kernel.exception where type = 'CORRECTION_NEEDED' and subject_ref = ${accountId}`);
};
/** The February items only: the helper's January reading is itself dated in the closed period. */
const february = async (accountId: string) => (await items(accountId)).filter((i) => i.dedupe_key === `correction:${accountId}:2025-02`);
const documents = async (accountId: string) => Number((await env.rows<{ n: string }>(sql`select count(*)::text n from billing.document where account_id = ${accountId}`))[0]!.n);

describe("bulk meter readings (M-12)", () => {
  it("ask for no correction when late, corrected or voided, while a customer meter's still does", async () => {
    const supply = await account("bulk");
    const customer = await account();
    const late = await record(supply.meterId, 113, "2025-02-15");
    await record(customer.meterId, 113, "2025-02-15");
    expect(late.reading.flags).toContain("CLOSED_PERIOD");
    expect(await items(supply.accountId)).toEqual([]);
    // (The customer's own January reading, recorded after the period closed, asks too.)
    expect(await february(customer.accountId)).toMatchObject([{ status: "open", owner_user_id: null }]);

    // With a document in the period too, so the "billed period" triggers (correction, void) would apply.
    expect(await issue(supply.accountId)).toMatchObject({ outcome: "issued" });
    const fixed = await env.admin.metering.readings.correct({ readingId: late.reading.id, value: 114, source: "office", reason: "Misread" });
    expect(await items(supply.accountId)).toEqual([]);
    await env.admin.metering.readings.void({ readingId: fixed.reading.id, reason: "Wrong meter" });
    expect(await items(supply.accountId)).toEqual([]);
  });

  it("an item raised before the fix closes through corrections.post, which prices nothing on a supply point", async () => {
    const supply = await account("bulk");
    await record(supply.meterId, 113, "2025-02-15");
    await withTenant(env.pool.db, env.orgA, (tx) =>
      raiseException(tx, env.orgA, { type: "CORRECTION_NEEDED", source: "billing", title: "Correction needed for 2025-02", subject: { kind: "account", ref: supply.accountId }, dedupeKey: `correction:${supply.accountId}:2025-02` }),
    );
    expect(await env.accountant().billing.corrections.post({ id: randomUUID(), accountId: supply.accountId, period: "2025-02" })).toMatchObject({ outcome: "nothing" });
    expect(await items(supply.accountId)).toMatchObject([{ status: "resolved" }]);
    expect(await documents(supply.accountId)).toBe(0);
  });
});

describe("a customer's reading dated in a closed period (U-415, M-11)", () => {
  const readingItem = async (readingId: string) => (await env.rows<{ type: string; status: string; owner_user_id: string | null }>(sql`select type, status, owner_user_id from kernel.exception where dedupe_key = ${`reading:${readingId}`}`))[0];

  it("is accepted and held for review; the correction is asked for when a reviewer approves it, in the team queue", async () => {
    const a = await account();
    const sent = await env.admin.metering.readings.record({ meterId: a.meterId, value: 113, readAt: at("2025-02-15"), source: "customer" });
    expect(sent.reading).toMatchObject({ status: "valid", cleared: false, flags: ["CLOSED_PERIOD"] });
    expect(await february(a.accountId)).toEqual([]);
    // Recorded by a member, the review item is theirs.
    expect(await readingItem(sent.reading.id)).toMatchObject({ type: "READING_EXCEPTION", status: "open", owner_user_id: env.members.admin.userId });

    await env.admin.metering.readings.approve({ readingId: sent.reading.id, reason: "Photo checked" });
    expect(await february(a.accountId)).toEqual([{ status: "open", owner_user_id: null, dedupe_key: `correction:${a.accountId}:2025-02` }]);
  });

  it("sent through the portal, the review item has no owner", async () => {
    const a = await account();
    const sent = await withTenant(env.pool.db, env.orgA, (tx) =>
      submitCustomerReading(
        { tx, organizationId: env.orgA, actor: { userId: null }, source: "api", audit: async () => {}, publish: async () => {} },
        [{ accountId: a.accountId, current: true, periods: [{ validFrom: "2020-01-01", validTo: null }] }],
        { id: randomUUID(), accountId: a.accountId, meterId: a.meterId, value: 113, readAt: at("2025-02-15") },
      ),
    );
    expect(sent.reading).toMatchObject({ source: "customer", cleared: false });
    expect(sent.reading.flags).toContain("CLOSED_PERIOD");
    expect(await readingItem(sent.reading.id)).toMatchObject({ type: "READING_EXCEPTION", status: "open", owner_user_id: null });
  });
});
