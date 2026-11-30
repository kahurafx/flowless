import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memberPhone } from "./schema/kernel";
import { withTenant } from "./tenant";
import { startTestDatabase, tenants, type TestDatabase } from "./testing";

/** Drizzle wraps driver errors; the Postgres error is the `cause`. */
const pgError = (pattern: RegExp) => ({ cause: { message: expect.stringMatching(pattern) } });

let t: TestDatabase;
let a: string;
let b: string;
beforeAll(async () => {
  t = await startTestDatabase();
  const member = async (organizationId: string) => {
    const userId = randomUUID();
    await t.admin.execute(sql`insert into auth.user (id, name, email) values (${userId}, 'Tech', ${`${userId}@example.test`})`);
    await t.admin.execute(sql`insert into auth.member (organization_id, user_id, role, created_at) values (${organizationId}, ${userId}, 'technician', now())`);
    return userId;
  };
  a = await member(tenants.a.id);
  b = await member(tenants.b.id);
});
afterAll(() => t?.stop());

const row = (organizationId: string, userId: string) => ({ organizationId, userId, phone: "254712345678", updatedBy: userId });

// K-07, K-01: staff phone numbers are tenant data.
describe("kernel.member_phone", () => {
  it("is isolated by tenant: no rows without one, only your own with one, no writing for another", async () => {
    await withTenant(t.app, tenants.b.id, (tx) => tx.insert(memberPhone).values(row(tenants.b.id, b)));
    expect(await t.app.select().from(memberPhone)).toEqual([]);
    expect(await withTenant(t.app, tenants.a.id, (tx) => tx.select().from(memberPhone))).toEqual([]);
    expect(await withTenant(t.app, tenants.a.id, (tx) => tx.delete(memberPhone).returning())).toEqual([]);
    await expect(withTenant(t.app, tenants.a.id, (tx) => tx.insert(memberPhone).values(row(tenants.b.id, a)))).rejects.toMatchObject(pgError(/row-level security/));
    expect(await t.admin.select().from(memberPhone)).toHaveLength(1);
  });

  it("belongs to a membership of the same organization and goes with it", async () => {
    await expect(withTenant(t.app, tenants.a.id, (tx) => tx.insert(memberPhone).values(row(tenants.a.id, b)))).rejects.toMatchObject(pgError(/member_phone_member_fk/));
    await withTenant(t.app, tenants.a.id, (tx) => tx.insert(memberPhone).values(row(tenants.a.id, a)));
    await t.admin.execute(sql`delete from auth.member where user_id = ${a}`);
    expect(await withTenant(t.app, tenants.a.id, (tx) => tx.select().from(memberPhone))).toEqual([]);
  });

  it("is out of reach of the auth role", async () => {
    await expect(t.auth.execute(sql`select * from kernel.member_phone`)).rejects.toMatchObject(pgError(/permission denied/));
  });
});
