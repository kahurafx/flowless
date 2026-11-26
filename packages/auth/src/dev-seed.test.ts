import * as authSchema from "@flowless/db/auth-schema";
import { startTestDatabase, type TestDatabase } from "@flowless/db/testing";
import { ADMIN_ROLES, ORGANIZATION_CODE_HEADER, qualifiedUsername, ROLES } from "@flowless/shared-types";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectAuth, type AuthConnection } from "./connect";
import { BWP_ORGANIZATION, DEV_ORGANIZATIONS, DEV_PASSWORD, devStaffEmail, seedDevIdentities } from "./dev-seed";

let t: TestDatabase;
let connection: AuthConnection;

beforeAll(async () => {
  t = await startTestDatabase();
  const url = t.urlFor("flowless_auth_api");
  await seedDevIdentities(url, [BWP_ORGANIZATION]);
  connection = connectAuth(url);
});
afterAll(async () => {
  await connection?.close();
  await t?.stop();
});

const { code, owner, staff } = BWP_ORGANIZATION;
const people = [
  { role: "owner" as const, email: owner.email, username: "" },
  ...staff.map((s) => ({ role: s.role, email: devStaffEmail(code, s), username: s.username })),
];

// K-01, K-03: the UAT organization's users sign in the way their role signs in.
describe("BWP dev identities", () => {
  it("covers every default role with usernames no other dev organization uses", () => {
    expect(new Set(people.map((p) => p.role))).toEqual(new Set(ROLES));
    const names = (o: { owner: { email: string }; staff: readonly { username: string }[] }) => [
      o.owner.email.split("@")[0]!,
      ...o.staff.map((s) => s.username),
    ];
    const taken = new Set<string>(DEV_ORGANIZATIONS.flatMap(names));
    const mine = names(BWP_ORGANIZATION);
    expect(new Set(mine).size).toBe(mine.length);
    expect(mine.filter((u) => taken.has(u))).toEqual([]);
  });

  it.each(people)("$role $email signs in with the right membership", async ({ role, email, username }) => {
    const headers = new Headers({ [ORGANIZATION_CODE_HEADER]: code });
    const signedIn = ADMIN_ROLES.includes(role)
      ? await connection.auth.api.signInEmail({ body: { email, password: DEV_PASSWORD }, headers, returnHeaders: true })
      : await connection.auth.api.signInUsername({ body: { username: qualifiedUsername(code, username), password: DEV_PASSWORD }, headers, returnHeaders: true });
    const cookie = signedIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const caller = await connection.getCaller(new Headers({ cookie }));
    expect(caller?.user.email).toBe(email);
    expect(caller?.member?.role).toBe(role);
    expect(caller?.session.activeOrganizationId).toBe(caller?.member?.organizationId);
    // Admin addresses are real-looking, not the reserved one staff without email get.
    if (ADMIN_ROLES.includes(role)) expect(email).toMatch(/@bwp\.test$/);
  });

  it("adds nothing when run again", async () => {
    const client = postgres(t.urlFor("flowless_auth_api"), { max: 1 });
    const db = drizzle(client, { schema: authSchema });
    const rows = async () => [
      (await db.select().from(authSchema.user)).length,
      (await db.select().from(authSchema.account)).length,
      (await db.select().from(authSchema.member)).length,
      (await db.select().from(authSchema.organization)).length,
    ];
    try {
      const before = await rows();
      // The test database already holds the two canary organizations, which have no users.
      expect(before.slice(0, 3)).toEqual([people.length, people.length, people.length]);
      await seedDevIdentities(t.urlFor("flowless_auth_api"), [BWP_ORGANIZATION]);
      expect(await rows()).toEqual(before);
    } finally {
      await client.end();
    }
  });
});
