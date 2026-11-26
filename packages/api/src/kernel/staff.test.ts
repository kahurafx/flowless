import { connectAuth, type AuthConnection } from "@flowless/auth";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { ORGANIZATION_CODE_HEADER, qualifiedUsername, type RoleKey } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaller } from "../root";
import { addMember, sessionOf, type Member } from "../test-support";

let t: TestDatabase;
let connection: AuthConnection;
let owner: Member;
beforeAll(async () => {
  t = await startTestDatabase();
  connection = connectAuth(t.urlFor("flowless_auth_api"));
  owner = await addMember(t, tenants.a.id, "owner");
});
afterAll(async () => {
  await connection?.close();
  await t?.stop();
});

const as = (m: Member) => createCaller({ db: t.app, session: sessionOf(m), source: "web", staff: connection.staff });

const password = "temporary-pass-1";
let n = 0;

/** A new staff account made by `by`, as a `Member` the other helpers accept. */
async function add(role: RoleKey, by: Member = owner, extra: { username?: string; email?: string } = {}) {
  const username = extra.username ?? `person${++n}`;
  const email = extra.email ?? (role === "owner" || role === "admin" ? `${username}@water.test` : undefined);
  const { userId } = await as(by).access.addMember({ name: `Person ${username}`, username, password, role, email });
  return { userId, organizationId: by.organizationId, role, username, email };
}

const headers = (code: string) => new Headers({ [ORGANIZATION_CODE_HEADER]: code });
const signInUsername = (local: string) =>
  connection.auth.api.signInUsername({
    body: { username: qualifiedUsername(tenants.a.slug, local), password },
    headers: headers(tenants.a.slug),
    returnHeaders: true,
  });
const signInEmail = (email: string) =>
  connection.auth.api.signInEmail({ body: { email, password }, headers: headers(tenants.a.slug), returnHeaders: true });
const cookieFrom = (h: Headers) => new Headers({ cookie: h.getSetCookie().map((c) => c.split(";")[0]).join("; ") });

async function rows<T extends Record<string, unknown>>(query: ReturnType<typeof sql>) {
  return [...(await t.admin.execute<T>(query))] as T[];
}
const roleOf = async (userId: string) =>
  (await rows<{ role: string }>(sql`select role from auth.member where user_id = ${userId}`))[0]?.role;
const auditOf = (userId: string) =>
  rows<{ action: string; actor_user_id: string; source: string; before: unknown; after: unknown }>(
    sql`select action, actor_user_id, source, before, after from kernel.audit_log where subject_id = ${userId} order by chain_index`,
  );

// K-03: staff accounts and roles. K-06: audit. Requirements §1: how each role signs in.
describe("adding a staff account", () => {
  it("creates a clerk who signs in with the organization code and username", async () => {
    const clerk = await add("clerk", owner, { username: "Wambui" });
    const { headers: set } = await signInUsername("wambui");
    const caller = await connection.getCaller(cookieFrom(set));
    expect(caller?.user.id).toBe(clerk.userId);
    expect(caller?.member).toEqual({ organizationId: tenants.a.id, role: "clerk" });
    await expect(createCaller({ db: t.app, session: caller }).access.me()).resolves.toMatchObject({ role: "clerk" });
    // No session is opened for the new person by creating them.
    const sessions = await rows(sql`select id from auth.session where user_id = ${clerk.userId}`);
    expect(sessions).toHaveLength(1);
  });

  it("audits who added whom, with the role and never the password", async () => {
    const cashier = await add("cashier");
    expect(await auditOf(cashier.userId)).toEqual([
      {
        action: "member.add",
        actor_user_id: owner.userId,
        source: "web",
        before: null,
        after: { name: `Person ${cashier.username}`, username: cashier.username, role: "cashier" },
      },
    ]);
    const everything = JSON.stringify(await rows(sql`select * from kernel.audit_log`));
    expect(everything).not.toContain(password);
    const [stored] = await rows<{ password: string }>(sql`select password from auth.account where user_id = ${cashier.userId}`);
    expect(stored!.password).not.toContain(password);
    expect(everything).not.toContain(stored!.password);
  });

  it("needs an email for owners and administrators, who sign in with it", async () => {
    for (const role of ["owner", "admin"] as const) {
      await expect(as(owner).access.addMember({ name: "No Email", username: `noemail${role}`, password, role })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: expect.stringContaining("email"),
      });
    }
    const admin = await add("admin", owner, { email: "Boss@Water.test" });
    await expect(signInEmail("boss@water.test")).resolves.toBeTruthy();
    expect(await roleOf(admin.userId)).toBe("admin");
    await expect(add("admin", owner, { email: "someone@canarya.staff.invalid" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("refuses a bad username, a short password and an unknown role", async () => {
    const base = { name: "X", password, role: "clerk" as const };
    await expect(as(owner).access.addMember({ ...base, username: "has space" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(as(owner).access.addMember({ ...base, username: "shortpw", password: "short" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(as(owner).access.addMember({ ...base, username: "janitor", role: "janitor" as never })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("keeps usernames unique within an organization only, and leaves nothing behind", async () => {
    await add("clerk", owner, { username: "shared" });
    const count = async () => (await rows(sql`select id from auth.user`)).length;
    const before = await count();
    await expect(add("cashier", owner, { username: "shared" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/already/),
    });
    await expect(add("admin", owner, { username: "other", email: "boss@water.test" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "That email is already in use",
    });
    expect(await count()).toBe(before);
    const ownerB = await addMember(t, tenants.b.id, "owner");
    await expect(add("clerk", ownerB, { username: "shared" })).resolves.toBeTruthy();
  });

  it("leaves no user holding the username when creation fails half way", async () => {
    // The user and credential rows are written before the membership, which fails here.
    await t.admin.execute(sql`create function auth.fail_member() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$`);
    await t.admin.execute(sql`create trigger fail_member before insert on auth.member for each row execute function auth.fail_member()`);
    try {
      await expect(add("clerk", owner, { username: "halfway" })).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    } finally {
      await t.admin.execute(sql`drop trigger fail_member on auth.member`);
      await t.admin.execute(sql`drop function auth.fail_member()`);
    }
    expect(await rows(sql`select id from auth.user where username = ${qualifiedUsername(tenants.a.slug, "halfway")}`)).toEqual([]);
    await expect(add("clerk", owner, { username: "halfway" })).resolves.toBeTruthy();
  });
});

describe("who may manage staff", () => {
  it("needs access:manage", async () => {
    const manager = await add("manager");
    await expect(add("clerk", manager)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(as(manager).access.setRole({ userId: owner.userId, role: "clerk" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("never lets someone give, or take away, a role holding permissions they lack", async () => {
    const lead = await add("manager");
    await as(owner).access.grant({ userId: lead.userId, permission: "access:manage" });
    const admin = await add("admin");

    const clerk = await add("clerk", lead);
    await as(lead).access.setRole({ userId: clerk.userId, role: "cashier" });
    expect(await roleOf(clerk.userId)).toBe("cashier");

    await expect(add("admin", lead)).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("admin") });
    await expect(as(lead).access.setRole({ userId: clerk.userId, role: "admin", email: "up@water.test" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(as(lead).access.setRole({ userId: admin.userId, role: "clerk" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("lets only an owner create or change an owner", async () => {
    const admin = await add("admin");
    const clerk = await add("clerk");
    await expect(add("owner", admin)).rejects.toMatchObject({ code: "FORBIDDEN", message: "Only an owner may create or change an owner" });
    await expect(as(admin).access.setRole({ userId: clerk.userId, role: "owner", email: "c@water.test" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(as(admin).access.setRole({ userId: owner.userId, role: "admin" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // An administrator still creates administrators.
    await expect(add("admin", admin)).resolves.toBeTruthy();
    await expect(add("owner")).resolves.toBeTruthy();
  });

  it("refuses a member limited to part of the organization", async () => {
    const admin = await add("admin");
    const scheme = await as(owner).hierarchy.createArea({ level: "scheme", code: "STAFF", name: "Staff scheme" });
    await as(owner).access.setScope({ userId: admin.userId, areaIds: [scheme.id], routeIds: [] });
    await expect(add("clerk", admin)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("does not reach another organization's members", async () => {
    const ownerB = await addMember(t, tenants.b.id, "owner");
    const clerkB = await addMember(t, tenants.b.id, "clerk");
    await expect(as(owner).access.setRole({ userId: clerkB.userId, role: "cashier" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await roleOf(clerkB.userId)).toBe("clerk");
    expect(Object.keys(await connection.staff.usernames(tenants.a.id))).not.toContain(ownerB.userId);
  });
});

describe("changing a role", () => {
  it("applies on the person's next request, with the same session, and is audited", async () => {
    const person = await add("cashier");
    const cookie = cookieFrom((await signInUsername(person.username)).headers);
    await as(owner).access.setRole({ userId: person.userId, role: "accountant" });
    const caller = await connection.getCaller(cookie);
    expect(caller?.member?.role).toBe("accountant");
    const me = await createCaller({ db: t.app, session: caller }).access.me();
    expect(me.permissions).toContain("billing:run");
    expect((await auditOf(person.userId)).at(-1)).toEqual({
      action: "member.change_role",
      actor_user_id: owner.userId,
      source: "web",
      before: { role: "cashier" },
      after: { role: "accountant" },
    });
    // Unchanged writes nothing.
    await as(owner).access.setRole({ userId: person.userId, role: "accountant" });
    expect(await auditOf(person.userId)).toHaveLength(2);
  });

  it("asks for an email when someone starts signing in by email, and keeps username sign-in on the way back", async () => {
    const person = await add("clerk");
    await expect(as(owner).access.setRole({ userId: person.userId, role: "admin" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await roleOf(person.userId)).toBe("clerk");
    await as(owner).access.setRole({ userId: person.userId, role: "admin", email: "promoted@water.test" });
    await expect(signInEmail("promoted@water.test")).resolves.toBeTruthy();
    await as(owner).access.setRole({ userId: person.userId, role: "clerk" });
    await expect(signInUsername(person.username)).resolves.toBeTruthy();
    await expect(signInEmail("promoted@water.test")).rejects.toMatchObject({ status: "UNAUTHORIZED" });
  });

  it("will not strand an onboarded administrator who has no username", async () => {
    const onboarded = await addMember(t, tenants.a.id, "admin");
    await expect(as(owner).access.setRole({ userId: onboarded.userId, role: "clerk" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("username"),
    });
  });

  it("never lets anyone change their own role", async () => {
    await expect(as(owner).access.setRole({ userId: owner.userId, role: "admin" })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "You cannot change your own role",
    });
  });

  it("keeps an owner when two owners demote each other at once", async () => {
    const ownerB = await addMember(t, tenants.b.id, "owner");
    const first = await add("owner", ownerB);
    const second = await add("owner", ownerB);
    // Leave exactly two owners in organization B.
    await t.admin.execute(
      sql`update auth.member set role = 'member' where organization_id = ${tenants.b.id} and role = 'owner' and user_id not in (${first.userId}, ${second.userId})`,
    );
    const outcomes = await Promise.allSettled([
      as(first).access.setRole({ userId: second.userId, role: "admin" }),
      as(second).access.setRole({ userId: first.userId, role: "admin" }),
    ]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
    const owners = await rows(sql`select 1 from auth.member where organization_id = ${tenants.b.id} and role = 'owner'`);
    expect(owners).toHaveLength(1);
  });

  it("is closed on Better Auth's own endpoint, which does not know these rules", async () => {
    const admin = await add("admin");
    const cookie = cookieFrom((await signInEmail(admin.email!)).headers).get("cookie")!;
    const post = (path: string) =>
      connection.auth.handler(
        new Request(`http://localhost:3000/api/auth/${path}`, {
          method: "POST",
          headers: { cookie, origin: "http://localhost:3000", "content-type": "application/json" },
          body: "{}",
        }),
      );
    for (const path of ["organization/update-member-role", "organization/remove-member", "organization/invite-member", "sign-up/email"]) {
      expect({ path, status: (await post(path)).status }).toEqual({ path, status: 404 });
    }
  });
});
