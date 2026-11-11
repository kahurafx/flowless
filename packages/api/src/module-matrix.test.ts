import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { DATA_QUALITY_RULE_KEYS, MODULE_KEYS, moduleMatrix, type ModuleKey } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { escalateApprovals } from "./kernel/approval-store";
import { setEntitlements } from "./kernel/entitlement-store";
import { dispatchOutbox } from "./kernel/events";
import { consumers, jobs } from "./wiring";
import { runJobs } from "./kernel/jobs";
import { sweepDataQuality, sweepStaleAccounts } from "./modules/accounts";
import { sweepProviderPolling } from "./modules/payments";
import { sweepOverdueWorkOrders } from "./modules/work-orders";
import { newSessionToken } from "./modules/portal/secrets";
import { createCaller } from "./root";
import { addMember, callerFor, callPath, procedures, type Member } from "./test-support";

/** Kernel routers: always mounted. Every other top-level key must be a module's. */
const KERNEL = new Set([
  "health",
  "organization",
  "config",
  "access",
  "hierarchy",
  "entitlements",
  "audit",
  "exceptions",
  "approvals",
  "files",
  "notifications",
  "support",
  "reports",
  "integrations",
]);
/** Module routers are mounted at the camelCase of their module key ("work-orders" → workOrders). */
const routerKey = (m: ModuleKey) => m.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
/**
 * A router several modules bring, mounted at the first one's key: it answers while any of
 * them is licensed. Work Orders comes with GIS alone at level basic (W-01).
 */
const SHARED: Partial<Record<ModuleKey, readonly ModuleKey[]>> = { "work-orders": ["work-orders", "gis"] };
/** The modules that license a path's router, or undefined for a kernel router. */
const modulesOf = (path: string): readonly ModuleKey[] | undefined => {
  const owner = MODULE_KEYS.find((m) => routerKey(m) === path.split(".")[0]);
  return owner ? (SHARED[owner] ?? [owner]) : undefined;
};

/** The portal's customer-side procedures: they take a customer token or an organization code, never a staff session. */
const CUSTOMER_SIDE = (path: string) => path === "portal.me" || path === "portal.signOut" || path.startsWith("portal.public.");

let t: TestDatabase;
let owner: Member;
beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, tenants.a.id, "owner");
  // Something for the data-quality sweep to find in every combination where Accounts is licensed: an account with no phone,
  // no service point and no category, with every rule raising exceptions.
  await setEntitlements(t.app, tenants.a.id, ["accounts"]);
  const caller = callerFor(t, owner);
  const customer = await caller.accounts.customers.create({ type: "person", name: "Matrix customer" });
  await caller.accounts.create({ customerId: customer.id });
  const rules = Object.fromEntries(DATA_QUALITY_RULE_KEYS.map((rule) => [rule, { raiseExceptions: true }]));
  await caller.config.set({ key: "accounts.data_quality", value: { rules }, expectedVersion: 0 });
});
afterAll(() => t?.stop());

// NF-31: absent modules never break others, for each module combination.
describe("module combination matrix", () => {
  it("mounts only kernel routers and module routers", () => {
    const strays = procedures().filter((p) => !KERNEL.has(p.path.split(".")[0]!) && !modulesOf(p.path));
    expect(strays.map((p) => p.path)).toEqual([]);
  });

  for (const combo of moduleMatrix()) {
    it(`${combo.name}: every endpoint answers, unlicensed modules are not found, the worker runs`, async () => {
      await setEntitlements(t.app, tenants.a.id, combo.modules);
      const caller = callerFor(t, owner);
      const broken: string[] = [];
      for (const { path } of procedures()) {
        if (CUSTOMER_SIDE(path)) continue; // portal customers are exercised below, with a customer session
        const modules = modulesOf(path);
        const licensed = !modules || modules.some((m) => combo.modules.includes(m));
        const module = modules?.join(" or ");
        try {
          await callPath(caller, path, undefined);
          if (!licensed) broken.push(`${path} answered while ${module} is unlicensed`);
        } catch (error) {
          const code = error instanceof TRPCError ? error.code : "NOT_A_TRPC_ERROR";
          if (!licensed && code !== "NOT_FOUND") broken.push(`${path}: ${code}, expected NOT_FOUND while ${module} is unlicensed`);
          if (licensed && (code === "INTERNAL_SERVER_ERROR" || code === "NOT_A_TRPC_ERROR")) {
            broken.push(`${path}: ${(error as Error).message}`);
          }
          // A shared router must not refuse its licence while one of its modules is licensed.
          if (licensed && code === "NOT_FOUND" && (error as Error).message.includes("not licensed")) {
            broken.push(`${path}: refused as unlicensed while ${module} is licensed`);
          }
        }
      }
      expect(broken).toEqual([]);

      // The portal's customer side (NF-31): without the portal licence every call is NOT_FOUND (unknown organization, unlicensed module),
      // with it nothing errors internally, whatever else is licensed.
      const portalOn = combo.modules.includes("portal");
      const identity = randomUUID();
      const { token, hash } = newSessionToken(tenants.a.id);
      await t.admin.execute(sql`insert into portal.customer_identity (id, organization_id, phone, verified_at) values (${identity}, ${tenants.a.id}, ${`254700${String(Math.floor(Math.random() * 900000) + 100000)}`}, now())`);
      await t.admin.execute(sql`insert into portal.portal_session (organization_id, identity_id, token_hash, expires_at) values (${tenants.a.id}, ${identity}, ${hash}, now() + interval '1 hour')`);
      const customerCaller = createCaller({ db: t.app, session: null, customerToken: token, clientIp: null });
      const orgCode = tenants.a.slug;
      const customerCalls: [string, unknown][] = [
        ["portal.public.branding", { orgCode }],
        ["portal.public.otpRequest", { orgCode, phone: "0700000123" }],
        ["portal.public.otpVerify", { orgCode, challengeId: randomUUID(), code: "123456" }],
        ["portal.public.claimStart", { orgCode, code: "AAAAA-AAAAA", phone: "0700000123" }],
        ["portal.me", undefined],
        ["portal.signOut", undefined],
      ];
      const portalBroken: string[] = [];
      for (const [path, input] of customerCalls) {
        const code = await callPath(customerCaller, path, input).then(
          () => "OK",
          (e: unknown) => (e instanceof TRPCError ? e.code : "NOT_A_TRPC_ERROR"),
        );
        if (!portalOn && code !== "NOT_FOUND") portalBroken.push(`${path}: ${code} while portal is unlicensed`);
        if (portalOn && (code === "INTERNAL_SERVER_ERROR" || code === "NOT_A_TRPC_ERROR" || code === "NOT_FOUND")) portalBroken.push(`${path}: ${code} while portal is licensed`);
      }
      expect(portalBroken).toEqual([]);

      await expect(dispatchOutbox(t.app, consumers)).resolves.toBeTruthy();
      await expect(runJobs(t.app, jobs)).resolves.toMatchObject({ failed: 0 });
      await expect(escalateApprovals(t.app)).resolves.toBeTypeOf("number");
      await expect(sweepOverdueWorkOrders(t.app)).resolves.toBeTypeOf("number");
      await expect(sweepStaleAccounts(t.app)).resolves.toBeTypeOf("number");
      await expect(sweepDataQuality(t.app)).resolves.toBeTypeOf("number");
      await expect(sweepProviderPolling(t.app)).resolves.toBeTypeOf("number");
    });
  }
});
