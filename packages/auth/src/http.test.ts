import { startTestDatabase, type TestDatabase } from "@flowless/db/testing";
import { DEFAULT_ROLES, ORGANIZATION_CODE_HEADER, qualifiedUsername } from "@flowless/shared-types";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Auth } from "./auth";
import { connectAuth, type AuthConnection } from "./connect";

// K-03, K-06, NF-05: what the public can do at /api/auth. Everything goes through
// `auth.handler`, as `apps/web` mounts it; `auth.api` stays the server's own door.

let t: TestDatabase;
let connection: AuthConnection;
let auth: Auth;

const password = "correct horse battery";
const CODE = "httporg";
let organizationId: string;
let ownerId: string;
let clerkId: string;
let managerId: string;
let ownerCookie: string;
let adminCookie: string;
let clerkCookie: string;

/** The whole public surface. Adding a path here is a security decision (see packages/auth/CLAUDE.md). */
const OPEN = [
  "/change-password",
  "/get-session",
  "/list-sessions",
  "/organization/list",
  "/revoke-other-sessions",
  "/revoke-session",
  "/revoke-sessions",
  "/sign-in/email",
  "/sign-in/username",
  "/sign-out",
  "/two-factor/disable",
  "/two-factor/enable",
  "/two-factor/generate-backup-codes",
  "/two-factor/get-totp-uri",
  "/two-factor/verify-backup-code",
  "/two-factor/verify-totp",
];

let address = 0;
/** One request to the handler, each from its own address so rate limits do not interfere. */
async function http(path: string, { body, cookie, method, headers }: { body?: unknown; cookie?: string; method?: string; headers?: Record<string, string> } = {}) {
  address += 1;
  const verb = method ?? (body === undefined ? "GET" : "POST");
  const response = await auth.handler(
    new Request(`http://localhost:3000/api/auth${path}`, {
      method: verb,
      headers: {
        origin: "http://localhost:3000",
        "content-type": "application/json",
        "x-forwarded-for": `10.1.${Math.floor(address / 250)}.${(address % 250) + 1}`,
        ...(cookie && { cookie }),
        ...headers,
      },
      body: verb === "GET" ? undefined : JSON.stringify(body ?? {}),
    }),
  );
  const text = await response.text();
  return {
    status: response.status,
    json: (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : null) as Record<string, unknown> | null,
    cookie: response.headers
      .getSetCookie()
      .filter((c) => !/max-age=0/i.test(c))
      .map((c) => c.split(";")[0])
      .join("; "),
  };
}

const signIn = (who: string, pw = password) =>
  http(who.includes("@") ? "/sign-in/email" : "/sign-in/username", {
    body: who.includes("@") ? { email: who, password: pw } : { username: qualifiedUsername(CODE, who), password: pw },
    headers: { [ORGANIZATION_CODE_HEADER]: CODE },
  });

async function rows<T extends Record<string, unknown>>(query: string) {
  return [...(await t.admin.execute<T>(query))] as T[];
}
const snapshot = () =>
  Promise.all([
    rows(`select id, name, slug, metadata from auth.organization where id = '${organizationId}'`),
    rows(`select user_id, role from auth.member where organization_id = '${organizationId}' order by user_id`),
    rows("select id, name, email, username, display_username from auth.user order by id"),
    rows("select id, status from auth.invitation order by id"),
  ]);
const memberId = async (userId: string) => (await rows<{ id: string }>(`select id from auth.member where user_id = '${userId}'`))[0]!.id;

/** Server-side, as onboarding and the dev seed do it. */
async function addStaff(local: string, role: string, email = `${local}@${CODE}.staff.invalid`) {
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: local, username: qualifiedUsername(CODE, local) } });
  await auth.api.addMember({ body: { userId: user.id, organizationId, role: role as "member" } });
  return user.id;
}

beforeAll(async () => {
  t = await startTestDatabase();
  connection = connectAuth(t.urlFor("flowless_auth_api"));
  auth = connection.auth;
  const { user } = await auth.api.signUpEmail({ body: { email: `owner@${CODE}.test`, password, name: "Owner" } });
  ownerId = user.id;
  organizationId = (await auth.api.createOrganization({ body: { name: "HTTP Water", slug: CODE, userId: ownerId } }))!.id;
  await addStaff("boss", "admin", `boss@${CODE}.test`);
  clerkId = await addStaff("clerk", "clerk");
  managerId = await addStaff("manager", "manager");
  ownerCookie = (await signIn(`owner@${CODE}.test`)).cookie;
  adminCookie = (await signIn(`boss@${CODE}.test`)).cookie;
  clerkCookie = (await signIn("clerk")).cookie;
});
afterAll(async () => {
  await connection?.close();
  await t?.stop();
});

describe("the public surface", () => {
  const endpoints = () =>
    Object.values(auth.api as unknown as Record<string, { path?: string; options?: { method?: string | string[] } }>).flatMap((e) =>
      e.path ? [{ path: e.path, methods: [e.options?.method ?? "GET"].flat() }] : [],
    );

  it("answers 404 on every endpoint that is not listed as open, signed in or not", async () => {
    const before = await snapshot();
    const closed = endpoints().filter((e) => !OPEN.includes(e.path));
    expect(closed.length).toBeGreaterThan(40);
    const reached: string[] = [];
    for (const { path, methods } of closed) {
      for (const method of methods) {
        for (const cookie of [undefined, ownerCookie]) {
          // A body or query that passes validation is not needed: the refusal comes first, and
          // an endpoint that is open would answer something other than 404 either way.
          const { status } = await http(path.replace(/:\w+/g, "x"), { method, cookie });
          if (status !== 404) reached.push(`${method} ${path} ${cookie ? "(owner)" : "(anonymous)"} ${status}`);
        }
      }
    }
    expect(reached).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it("lists as open only endpoints that exist", () => {
    const paths = endpoints().map((e) => e.path);
    for (const path of OPEN) expect(paths).toContain(path);
  });
});

describe("closed over HTTP, with nothing changed", () => {
  /** Refused, and the organization, members, users and invitations are as they were. */
  async function refused(path: string, options: Parameters<typeof http>[1]) {
    const before = await snapshot();
    const response = await http(path, options);
    expect({ path, status: response.status }).toEqual({ path, status: 404 });
    expect(await snapshot()).toEqual(before);
  }

  it("public sign-up cannot take a staff username or an email", async () => {
    await refused("/sign-up/email", { body: { email: "x@evil.test", password, name: "x", username: qualifiedUsername(CODE, "newhire") } });
    await refused("/sign-up/email", { body: { email: "y@evil.test", password, name: "y", displayUsername: qualifiedUsername(CODE, "second") } });
    await refused("/sign-up/email", { body: { email: `future@${CODE}.test`, password, name: "z" } });
    // A taken username answers the same: the refusal comes before the username plugin's lookup.
    await refused("/sign-up/email", { body: { email: "z@evil.test", password, name: "z", username: qualifiedUsername(CODE, "clerk") } });
    await refused("/update-user", { cookie: clerkCookie, body: { username: qualifiedUsername(CODE, "boss") } });

    // So the administrator can still create the person.
    const added = await connection.staff.add(
      { organizationId, userId: ownerId, permissions: new Set(DEFAULT_ROLES.owner), source: "web" },
      { name: "New Hire", username: "newhire", password, role: "clerk" },
    );
    expect(added.ok).toBe(true);
    expect((await signIn("newhire")).status).toBe(200);
  });

  it("variants of a closed path do not get through", async () => {
    const before = await snapshot();
    for (const path of ["/sign-up/email/", "//sign-up/email", "/sign-up//email", "/SIGN-UP/EMAIL", "/sign-up%2Femail", "/sign-up/email?x=1"]) {
      const response = await http(path, { body: { email: "v@evil.test", password, name: "v" } });
      expect({ path, status: response.status }).toEqual({ path, status: 404 });
    }
    expect(await snapshot()).toEqual(before);
  });

  it("nobody changes their own username or name", async () => {
    await refused("/update-user", { cookie: clerkCookie, body: { username: "otherorg.victim" } });
    await refused("/update-user", { cookie: clerkCookie, body: { name: "Owner" } });
    await refused("/update-user", { cookie: ownerCookie, body: { username: "otherorg.hire", displayUsername: "otherorg.hire" } });
  });

  it("a session cannot be pointed at another organization", async () => {
    await refused("/update-session", { cookie: clerkCookie, body: { activeOrganizationId: crypto.randomUUID() } });
    await refused("/organization/set-active", { cookie: clerkCookie, body: { organizationId: null } });
  });

  it("members are not removed, and do not leave", async () => {
    await refused("/organization/remove-member", { cookie: adminCookie, body: { memberIdOrEmail: await memberId(managerId) } });
    await refused("/organization/leave", { cookie: clerkCookie, body: { organizationId } });
    await refused("/organization/update-member-role", { cookie: adminCookie, body: { memberId: await memberId(clerkId), role: "admin" } });
  });

  it("invitations cannot be made, answered, cancelled or read", async () => {
    await refused("/organization/invite-member", { cookie: adminCookie, body: { email: "invitee@evil.test", role: "accountant" } });

    // One already in the database (made before this change) is of no use to its recipient.
    const invitation = await auth.api.createInvitation({
      headers: new Headers({ cookie: ownerCookie }),
      body: { email: "loose@evil.test", role: "admin" },
    });
    const recipient = await auth.api.signUpEmail({ body: { email: "loose@evil.test", password, name: "Loose" }, returnHeaders: true });
    const cookie = recipient.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

    await refused("/organization/accept-invitation", { cookie, body: { invitationId: invitation.id } });
    await refused("/organization/reject-invitation", { cookie, body: { invitationId: invitation.id } });
    await refused("/organization/cancel-invitation", { cookie: adminCookie, body: { invitationId: invitation.id } });
    await refused(`/organization/get-invitation?id=${invitation.id}`, { cookie: adminCookie });
    await refused("/organization/list-invitations", { cookie: adminCookie });
  });

  it("organizations are not created, renamed or deleted", async () => {
    await refused("/organization/create", { cookie: ownerCookie, body: { name: "Side", slug: "side" } });
    await refused("/organization/create", { body: { name: "Side", slug: "side", userId: ownerId } });
    await refused("/organization/update", { cookie: adminCookie, body: { organizationId, data: { slug: "hijacked" } } });
    await refused("/organization/update", { cookie: ownerCookie, body: { organizationId, data: { name: "Renamed", metadata: { x: 1 } } } });
    await refused("/organization/delete", { cookie: ownerCookie, body: { organizationId } });
  });

  it("the member directory and username lookups are not readable", async () => {
    for (const path of ["/organization/get-full-organization", "/organization/list-members", "/organization/get-organization"]) {
      await refused(path, { cookie: clerkCookie });
    }
    await refused("/is-username-available", { body: { username: qualifiedUsername(CODE, "clerk") } });
    await refused("/organization/check-slug", { cookie: clerkCookie, body: { slug: CODE } });
  });
});

/** RFC 4648 base32, as in a `otpauth://` URI, back to the secret Better Auth signs with. */
function secretFrom(totpURI: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...new URL(totpURI).searchParams.get("secret")!].map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0")).join("");
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2))).toString("utf8");
}

describe("what clients use stays open", () => {
  it("an owner signs in by email, staff by username; the session, organization list and sign-out work", async () => {
    for (const who of [`owner@${CODE}.test`, "clerk"]) {
      const signedIn = await signIn(who);
      expect(signedIn.status).toBe(200);
      const session = await http("/get-session", { cookie: signedIn.cookie });
      expect(session.json).toMatchObject({ session: { activeOrganizationId: organizationId } });
      // The mobile app reads this when it opens.
      const organizations = await http("/organization/list", { cookie: signedIn.cookie });
      expect(organizations.json).toEqual([expect.objectContaining({ id: organizationId, slug: CODE })]);
      expect((await http("/sign-out", { cookie: signedIn.cookie, body: {} })).status).toBe(200);
      expect((await http("/get-session", { cookie: signedIn.cookie })).json).toBeNull();
    }
  });

  it("a wrong password and a wrong organization code are still refused", async () => {
    expect((await signIn("clerk", "wrong password!")).status).toBe(401);
    const elsewhere = await http("/sign-in/username", { body: { username: qualifiedUsername(CODE, "clerk"), password }, headers: { [ORGANIZATION_CODE_HEADER]: "other" } });
    expect(elsewhere.status).toBe(401);
  });

  it("a user enrols in two-factor, signs in with a code or a backup code, and turns it off", async () => {
    await addStaff("secure", "clerk");
    const first = (await signIn("secure")).cookie;
    const enabled = await http("/two-factor/enable", { cookie: first, body: { password } });
    expect(enabled.status).toBe(200);
    const { totpURI, backupCodes } = enabled.json as { totpURI: string; backupCodes: string[] };
    const totp = async () => (await auth.api.generateTOTP({ body: { secret: secretFrom(totpURI) } })).code;
    const enrolled = await http("/two-factor/verify-totp", { cookie: first, body: { code: await totp() } });
    expect(enrolled.status).toBe(200);

    const challenged = await signIn("secure");
    expect(challenged.json).toMatchObject({ twoFactorRedirect: true });
    const verified = await http("/two-factor/verify-totp", { cookie: challenged.cookie, body: { code: await totp() } });
    expect(verified.status).toBe(200);

    const again = await signIn("secure");
    const backup = await http("/two-factor/verify-backup-code", { cookie: again.cookie, body: { code: backupCodes[0] } });
    expect(backup.status).toBe(200);

    expect((await http("/two-factor/get-totp-uri", { cookie: backup.cookie, body: { password } })).status).toBe(200);
    expect((await http("/two-factor/generate-backup-codes", { cookie: backup.cookie, body: { password } })).status).toBe(200);
    expect((await http("/two-factor/disable", { cookie: backup.cookie, body: { password } })).status).toBe(200);
  });

  it("a user changes their password and manages their own sessions", async () => {
    await addStaff("changer", "clerk");
    const here = (await signIn("changer")).cookie;
    const there = (await signIn("changer")).cookie;
    const sessions = await http("/list-sessions", { cookie: here });
    // The server-side sign-up in addStaff opened one too.
    expect((sessions.json as unknown as unknown[]).length).toBeGreaterThanOrEqual(2);
    const other = (await http("/get-session", { cookie: there })).json as { session: { token: string } };
    expect((await http("/revoke-session", { cookie: here, body: { token: other.session.token } })).status).toBe(200);
    expect((await http("/revoke-other-sessions", { cookie: here, body: {} })).status).toBe(200);
    expect((await http("/change-password", { cookie: here, body: { currentPassword: password, newPassword: "a brand new password" } })).status).toBe(200);
    expect((await signIn("changer", "a brand new password")).status).toBe(200);
    expect((await http("/revoke-sessions", { cookie: here, body: {} })).status).toBe(200);
  });
});
