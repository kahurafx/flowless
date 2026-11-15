import { withTenant } from "@flowless/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dmaMembership } from "../index";
import { setupAccountsEnv, type AccountsEnv } from "./test-support";

let env: AccountsEnv;
beforeAll(async () => {
  env = await setupAccountsEnv();
});
afterAll(() => env?.t.stop());

const inTenant = <T>(org: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(env.t.app, org, fn);

describe("dmaMembership (R-01)", () => {
  it("lists the service points in a DMA with their account, category, connection status and whether consumption is billed", async () => {
    const category = randomUUID();
    const customer = await env.person(env.clerk(), "Membership Owner");
    const account = await env.clerk().accounts.create({ customerId: customer.id, categoryId: category });
    const inside = await env.clerk().accounts.servicePoints.create({ accountId: account.id, address: "Plot 1", schemeId: env.areas.scheme, zoneId: env.areas.zone, dmaId: env.areas.dma });
    const unplaced = await env.clerk().accounts.servicePoints.create({ accountId: account.id, address: "Plot 2" });

    const all = await inTenant(env.orgA, (tx) => dmaMembership(tx));
    const mine = all.find((r) => r.servicePointId === inside.id);
    expect(mine).toMatchObject({ dmaId: env.areas.dma, accountId: account.id, categoryId: category, connectionStatus: "PLANNED" });
    expect(typeof mine!.billsConsumption).toBe("boolean");
    expect(all.some((r) => r.servicePointId === unplaced.id)).toBe(false);

    expect((await inTenant(env.orgA, (tx) => dmaMembership(tx, { dmaIds: [env.areas.dma] }))).map((r) => r.servicePointId)).toContain(inside.id);
    expect(await inTenant(env.orgA, (tx) => dmaMembership(tx, { dmaIds: [randomUUID()] }))).toEqual([]);
    expect(await inTenant(env.orgA, (tx) => dmaMembership(tx, { dmaIds: [] }))).toEqual([]);
  });

  it("never returns another organization's service points", async () => {
    expect(await inTenant(env.orgB, (tx) => dmaMembership(tx))).toEqual([]);
  });
});
