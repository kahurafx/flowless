// Dev-only seed of the UAT organization BWP, Bibirioni Water Project (`pnpm db:seed:bwp`, docs/uat.md).
// Separate from `pnpm db:seed`. Idempotent. Identities come from @flowless/auth; everything else is written
// through the real API, as in seed-dev.ts. New data is added as a step in `src/bwp/` and called below.
import { consumers, createCaller, drainOutbox, setEntitlements } from "@flowless/api";
import { connectAuth } from "@flowless/auth";
import { BWP_ORGANIZATION, DEV_PASSWORD, devStaffEmail, seedDevIdentities } from "@flowless/auth/dev-seed";
import { createDatabase } from "@flowless/db";
import { ADMIN_ROLES, MODULE_KEYS, ORGANIZATION_CODE_HEADER, qualifiedUsername } from "@flowless/shared-types";
import type { Api, BwpContext } from "./bwp/context";
import { readBwpSource, seedBwpCustomers } from "./bwp/customers";
import { fromMinor } from "./bwp/balances";
import { assertHistoryPrerequisites, seedBwpHistory } from "./bwp/history";
import { BWP_GRANTS, grantBwpPermissions, scopeBwpStaff } from "./bwp/staff";
import { assertUatPrerequisites, seedBwpUat } from "./bwp/uat";
import { pausePhotoRule } from "./photo-rule";

const authUrl = process.env.DATABASE_AUTH_URL;
const appUrl = process.env.DATABASE_URL;
if (!authUrl || !appUrl) throw new Error("DATABASE_AUTH_URL and DATABASE_URL must be set (see .env.example)");
if (process.env.NODE_ENV === "production") throw new Error("Refusing to seed dev data in production");

const org = BWP_ORGANIZATION;
const ownerName = org.owner.email.split("@")[0]!;
// Read first: a missing or unreadable balances file stops the seed before it writes anything.
const source = readBwpSource();
assertHistoryPrerequisites();
assertUatPrerequisites();

await seedDevIdentities(authUrl, [org]);

const identity = connectAuth(authUrl);
const database = createDatabase(appUrl);
const admin = process.env.DATABASE_ADMIN_URL ? createDatabase(process.env.DATABASE_ADMIN_URL) : null;
const drain = () => drainOutbox(database.db, consumers);
const sessions: Headers[] = [];

/** Signs in the way the app does: the organization code header, then email (owner, admin) or username. */
async function signIn(who: { email: string } | { username: string }) {
  const orgHeader = new Headers({ [ORGANIZATION_CODE_HEADER]: org.code });
  const { headers: signedIn } =
    "email" in who
      ? await identity.auth.api.signInEmail({ body: { email: who.email, password: DEV_PASSWORD }, headers: orgHeader, returnHeaders: true })
      : await identity.auth.api.signInUsername({ body: { username: qualifiedUsername(org.code, who.username), password: DEV_PASSWORD }, headers: orgHeader, returnHeaders: true });
  const headers = new Headers({ cookie: signedIn.getSetCookie().map((c) => c.split(";")[0]).join("; ") });
  sessions.push(headers);
  const caller = await identity.getCaller(headers);
  if (!caller?.member) throw new Error(`Could not sign in as ${"email" in who ? who.email : who.username}`);
  return { headers, caller, api: createCaller({ db: database.db, session: caller }) };
}

// Switches the reading photo rule back on, also when a step below fails.
let restorePhotoRule = async () => {};
try {
  // Onboarding publishes organization.created; deliver it (the worker would) so the settings exist.
  await drain();

  const owner = await signIn({ email: org.owner.email });
  const organizationId = owner.caller.member!.organizationId;

  // Step 1: licences (K-04), every module, as MAJISAFI has. Flowless sets them, so there is no procedure.
  // Licensing gives Tariffs its default categories, charge items and invoice types: settle it before going on.
  await setEntitlements(database.db, organizationId, MODULE_KEYS);
  await drain();

  const { members } = await identity.auth.api.listMembers({ headers: owner.headers, query: { organizationId } });
  const userIds = new Map(
    [{ username: ownerName, email: org.owner.email }, ...org.staff.map((s) => ({ username: s.username, email: devStaffEmail(org.code, s) }))].map(({ username, email }) => {
      const member = members.find((m) => m.user.email === email);
      if (!member) throw new Error(`No member ${username} in ${org.code}`);
      return [username, member.userId] as const;
    }),
  );
  const callers = new Map<string, Promise<Api>>();
  const ctx: BwpContext = {
    organizationId,
    db: database.db,
    admin: admin?.db ?? null,
    api: owner.api,
    session: owner.caller,
    as:(username) => {
      const person = org.staff.find((s) => s.username === username);
      if (!person) throw new Error(`No staff ${username} in ${org.code}`);
      const who = ADMIN_ROLES.includes(person.role) ? { email: devStaffEmail(org.code, person) } : { username };
      const caller = callers.get(username) ?? signIn(who).then((s) => s.api);
      callers.set(username, caller);
      return caller;
    },
    userIds,
    drain,
  };

  // The history and scenario readings of the steps below carry no photo.
  restorePhotoRule = await pausePhotoRule(owner.api);

  // Step 2: extra permissions (K-03).
  await grantBwpPermissions(ctx);

  // Step 3: tariffs, areas, routes and customers (Q-01 to Q-04), before the scopes below.
  const imported = await seedBwpCustomers(ctx, source);

  // Step 4: zone limits (K-03), on the zones of step 3.
  const scopes = await scopeBwpStaff(ctx);

  // Step 5: August to October 2026, read, billed and paid (docs/uat.md).
  const history = await seedBwpHistory(ctx, source);

  // Step 6: the data the UAT scenarios need (docs/uat.md), the map, network and water balances included.
  const uat = await seedBwpUat(ctx, source);

  // Let whatever the steps published settle, as the worker would.
  await drain();
  await restorePhotoRule();

  console.log("%s (code %s), password %s", org.name, org.code, DEV_PASSWORD);
  console.log("  %s (owner)", org.owner.email);
  for (const s of org.staff) {
    const grants = BWP_GRANTS[s.username];
    console.log("  %s (%s)%s", s.email ?? s.username, s.role, grants ? ` + ${grants.join(", ")}` : "");
  }
  for (const [username, zone] of Object.entries(scopes.applied)) console.log("  %s is now limited to zone %s", username, zone);
  if (scopes.pending.length) console.log("  Not limited to a zone (it does not exist): %s", scopes.pending.join(", "));
  console.log("  %d accounts; opening balances at 31 July 2026, checked against the file:", imported.accounts);
  for (const [route, sum] of imported.balances) console.log("    %s %s", route, fromMinor(sum));
  console.log("  4-dial meter just under rollover (U-305): account %s", source.plan.rolloverAccount);
  console.log("  Metered accounts without a baseline (U-1306): %s", source.plan.noBaselineAccounts.join(", "));
  console.log("  %d account numbers repaired, renumbered or left out: %s", imported.changes, imported.reportPath);
  for (const line of [...history, ...uat]) console.log(line);
} finally {
  // Before signing out: the setting is saved as the owner.
  await restorePhotoRule().catch((error: unknown) => console.warn("The reading photo rule could not be switched back on (Metering settings)", error));
  // Sign out, so a run leaves no sessions behind. The sign-ins stay in the audit log.
  for (const headers of sessions) await identity.auth.api.signOut({ headers }).catch((error: unknown) => console.warn("Sign-out failed", error));
  await identity.close();
  await admin?.close();
  await database.close();
}
