import { withTenant } from "@flowless/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { billedUnitsByAccount } from "../index";
import { setupBillingEnv, type BillingEnv } from "./test-support";

let env: BillingEnv;
beforeAll(async () => {
  env = await setupBillingEnv();
});
afterAll(() => env?.t.stop());

const read = (from: string, to: string, accountIds?: string[]) => withTenant(env.t.app, env.orgA, (tx) => billedUnitsByAccount(tx, { from, to, ...(accountIds ? { accountIds } : {}) }));
const issue = (account: string, over: Record<string, unknown>) => env.admin.billing.invoices.issueUsage(env.usage(account, over) as never);

describe("billedUnitsByAccount (R-01)", () => {
  it("counts units once when estimates are trued up by a later actual bill", async () => {
    const account = env.newAccount();
    const readings = [{ period: "2025-01", kind: "actual" as const, dial: 100 }];
    await issue(account, { period: "2025-02", reading: { units: 10 }, readings });
    const [estimated] = await read("2025-02-01", "2025-02-28", [account]);
    expect(estimated).toMatchObject({ units: 10, estimatedUnits: 10, actualUnits: 0, actualSpansWindow: false });

    await issue(account, { period: "2025-03", reading: { units: 10 }, readings });
    await issue(account, { period: "2025-04", reading: { dial: 130 }, readings });
    const [all] = await read("2025-02-01", "2025-04-30", [account]);
    expect(all).toMatchObject({ units: 30, estimatedUnits: 0, actualUnits: 30, actualSpansWindow: true });
  });

  it("does not count a voided bill, and leaves out accounts with nothing in the window", async () => {
    const account = env.newAccount();
    const readings = [{ period: "2025-01", kind: "actual" as const, dial: 100 }];
    const result = await issue(account, { period: "2025-02", reading: { dial: 120 }, readings });
    if (result.outcome !== "issued") throw new Error("expected an invoice");
    expect((await read("2025-02-01", "2025-02-28", [account]))[0]).toMatchObject({ units: 20, actualSpansWindow: true });
    expect(await read("2026-02-01", "2026-02-28", [account])).toEqual([]);
    await env.admin.billing.documents.void({ idempotencyKey: env.key("void"), documentId: result.document.id, reason: "test" });
    expect(await read("2025-02-01", "2025-02-28", [account])).toEqual([]);
    expect(await read("2025-02-01", "2025-02-28", [])).toEqual([]);
  });

  it("takes a whole DMA's accounts in one call (one bound parameter, not one per account)", async () => {
    const ids = Array.from({ length: 70_000 }, () => randomUUID());
    expect(await read("2025-02-01", "2025-02-28", ids)).toEqual([]);
  });

  it("is confined to the organization", async () => {
    const other = await withTenant(env.t.app, env.orgB, (tx) => billedUnitsByAccount(tx, { from: "2025-01-01", to: "2025-12-31" }));
    expect(other).toEqual([]);
  });
});
