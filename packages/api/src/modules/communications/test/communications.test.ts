import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { addMember, callerFor, type Member } from "../../../test-support";

let t: TestDatabase;
let owner: Member;
let ownerB: Member;
beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, tenants.a.id, "owner");
  ownerB = await addMember(t, tenants.b.id, "owner");
  await setEntitlements(t.app, tenants.a.id, ["communications"]);
  await setEntitlements(t.app, tenants.b.id, []);
});
afterAll(() => t?.stop());

describe("communications router (C1)", () => {
  it("computes the wallet balance from the ledger, per currency", async () => {
    const caller = callerFor(t, owner);
    expect(await caller.communications.wallet.balance()).toEqual([]);
    const org = tenants.a.id;
    await t.admin.execute(sql`insert into communications.wallet_ledger (organization_id, kind, amount, currency) values (${org}, 'top_up', 10000, 'KES'), (${org}, 'adjustment', -250, 'KES'), (${org}, 'top_up', 5, 'USD')`);
    expect(await caller.communications.wallet.balance()).toEqual([
      { currency: "KES", balance: 9_750n },
      { currency: "USD", balance: 5n },
    ]);
  });

  it("lists messages and open fallback entries, and answers NOT_FOUND when unlicensed", async () => {
    const caller = callerFor(t, owner);
    const org = tenants.a.id;
    await t.admin.execute(sql`insert into communications.message (organization_id, channel, purpose, subject_type, subject_ref, recipient, template_key, language, body)
      values (${org}, 'sms', 'invoice', 'invoice', 'inv-1', '254700000001', 'billing.invoice_issued', 'en', 'hello')`);
    await t.admin.execute(sql`insert into communications.fallback_queue (organization_id, subject_type, subject_ref, purpose, reason, route) values (${org}, 'account', 'acc-1', 'invoice', 'no_phone', 'print')`);
    const messages = await caller.communications.messages.list();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ status: "queued", channel: "sms", subjectRef: "inv-1" });
    expect(await caller.communications.messages.list({ statuses: ["delivered"] })).toEqual([]);
    expect(await caller.communications.messages.list({ purposes: ["receipt"] })).toEqual([]);
    expect(await caller.communications.messages.list({ purposes: ["invoice"] })).toHaveLength(1);
    const detail = await caller.communications.messages.get({ messageId: messages[0]!.id });
    expect(detail.message).toMatchObject({ body: "hello", status: "queued" });
    expect(detail.receipts).toEqual([]);
    await expect(callerFor(t, ownerB).communications.messages.get({ messageId: messages[0]!.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await caller.communications.fallback.list()).toMatchObject([{ reason: "no_phone", route: "print" }]);
    await expect(callerFor(t, ownerB).communications.messages.list()).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
