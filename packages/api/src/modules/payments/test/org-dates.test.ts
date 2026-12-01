import { withTenant } from "@flowless/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { systemEnv } from "../../../kernel/action-env";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { customerPayments, ingestPayment } from "..";
import { setupPaymentsEnv, type PaymentsEnv } from "./test-support";

/* A payment's date is the organization's (NF-33): it is compared with the periods a customer held the account (U-03). */

let env: PaymentsEnv;
beforeAll(async () => {
  env = await setupPaymentsEnv();
  await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "billing", "payments"]);
});
afterAll(() => env?.t.stop());

describe("the portal's payments", () => {
  it("gives a payment in the first hour of a day to the holder of that day", async () => {
    const customer = await env.admin.accounts.customers.create({ type: "person", name: "Holder" });
    const account = await env.admin.accounts.create({ customerId: customer.id });
    await env.admin.accounts.activate({ accountId: account.id, reason: "Test" }).catch(() => undefined);
    // 00:30 on 1 March 2026 in Nairobi (the default zone): 28 February in UTC.
    const result = await withTenant(env.t.app, env.orgA, (tx) =>
      ingestPayment(systemEnv(tx, env.orgA), { channel: "mpesa_c2b", providerReference: `QX${randomUUID().slice(0, 8)}`, amount: 5_000n, currency: "KES", accountReference: account.number, occurredAt: new Date("2026-02-28T21:30:00Z"), payload: {} }),
    );
    expect(result.accountId).toBe(account.id);
    const held = (validFrom: string, validTo: string | null) =>
      withTenant(env.t.app, env.orgA, (tx) => customerPayments(tx, [{ accountId: account.id, number: account.number, periods: [{ validFrom, validTo }] }], { limit: 10, offset: 0 }));
    expect((await held("2026-03-01", null)).map((p) => p.id)).toEqual([result.eventId]);
    expect(await held("2025-01-01", "2026-03-01")).toEqual([]);
  });
});
