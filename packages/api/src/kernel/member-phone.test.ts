import { area as areaTable, withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addMember, callerFor, type Member } from "../test-support";
import { raiseException } from "./exception-store";
import { staffSmsKey } from "./member-phone";

let t: TestDatabase;
let owner: Member;
let manager: Member;
let tech: Member;
let other: Member;
let ownerB: Member;
const A = tenants.a.id;
const MSISDN = "254712345678";

beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, A, "owner");
  manager = await addMember(t, A, "manager");
  tech = await addMember(t, A, "technician");
  other = await addMember(t, A, "clerk");
  ownerB = await addMember(t, tenants.b.id, "owner");
});
afterAll(() => t?.stop());

const audits = (userId: string) =>
  t.admin.execute<{ before: unknown; after: unknown; actor_user_id: string }>(
    sql`select before, after, actor_user_id from kernel.audit_log where organization_id = ${A} and action = 'access.set_phone' and subject_id = ${userId} order by chain_index`,
  );
const status = async (key: string) =>
  (await t.admin.execute<{ status: string }>(sql`select status from kernel.exception where organization_id = ${A} and dedupe_key = ${key}`))[0]?.status;

// K-07, N-07: staff phone numbers.
describe("staff phone numbers", () => {
  it("a member saves, reads and removes their own number, normalised and audited masked", async () => {
    const me = callerFor(t, tech).access;
    expect(await me.myPhone()).toEqual({ phone: null });
    expect(await me.setMyPhone({ phone: "0712 345 678" })).toEqual({ phone: MSISDN, changed: true });
    expect(await me.setMyPhone({ phone: "+254712345678" })).toEqual({ phone: MSISDN, changed: false });
    expect(await me.myPhone()).toEqual({ phone: MSISDN });
    expect(await me.setMyPhone({ phone: "" })).toEqual({ phone: null, changed: true });
    expect(await me.setMyPhone({ phone: null })).toEqual({ phone: null, changed: false });
    expect(await me.myPhone()).toEqual({ phone: null });

    const log = await audits(tech.userId);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ before: { phone: null }, after: { phone: "*********678" }, actor_user_id: tech.userId });
    expect(JSON.stringify(log)).not.toContain(MSISDN);
  });

  it("refuses what is not a usable number", async () => {
    for (const phone of ["12", "0777777777", "call me"]) {
      await expect(callerFor(t, tech).access.setMyPhone({ phone })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  it("only holders of access:manage read or change another member's number", async () => {
    await callerFor(t, owner).access.setPhone({ userId: tech.userId, phone: "0712345678" });
    expect(await callerFor(t, owner).access.phones()).toEqual([expect.objectContaining({ userId: tech.userId, phone: MSISDN })]);
    for (const m of [manager, other, tech]) {
      await expect(callerFor(t, m).access.phones()).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(callerFor(t, m).access.setPhone({ userId: tech.userId, phone: null })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(await callerFor(t, other).access.myPhone()).toEqual({ phone: null });
  });

  it("an access:manage holder limited to an area cannot read or change numbers", async () => {
    const [area] = await withTenant(t.app, A, (tx) => tx.insert(areaTable).values({ organizationId: A, level: "zone", code: "PH", name: "Phone area" }).returning());
    await callerFor(t, owner).access.grant({ userId: manager.userId, permission: "access:manage" });
    await callerFor(t, owner).access.setScope({ userId: manager.userId, areaIds: [area!.id], routeIds: [] });
    await expect(callerFor(t, manager).access.phones()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(callerFor(t, manager).access.setPhone({ userId: tech.userId, phone: null })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await callerFor(t, owner).access.setScope({ userId: manager.userId, areaIds: [], routeIds: [] });
    await callerFor(t, owner).access.revoke({ userId: manager.userId, permission: "access:manage" });
  });

  it("another organization neither sees nor sets it, and a non-member is not found", async () => {
    const b = callerFor(t, ownerB).access;
    expect(await b.phones()).toEqual([]);
    await expect(b.setPhone({ userId: tech.userId, phone: "0712000001" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await b.setPhone({ userId: tech.userId, phone: null })).toEqual({ phone: null, changed: false });
    await expect(callerFor(t, owner).access.setPhone({ userId: randomUUID(), phone: "0712000001" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await callerFor(t, tech).access.myPhone()).toEqual({ phone: MSISDN });
  });

  it("saving a number resolves the member's number-related SMS exceptions, not the others", async () => {
    await withTenant(t.app, A, async (tx) => {
      for (const reason of ["no_phone", "no_template"] as const) {
        await raiseException(tx, A, { type: "UNDELIVERED_MESSAGE", source: "communications", title: reason, subject: { kind: "member", ref: other.userId }, dedupeKey: staffSmsKey(other.userId, reason) });
      }
    });
    await callerFor(t, other).access.setMyPhone({ phone: "0722345678" });
    expect(await status(staffSmsKey(other.userId, "no_phone"))).toBe("resolved");
    expect(await status(staffSmsKey(other.userId, "no_template"))).toBe("open");
  });
});
