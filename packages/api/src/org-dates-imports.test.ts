import { createDatabase, withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { addDays, todayIn } from "@flowless/shared-types";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importEnv } from "./kernel/action-env";
import { setEntitlements } from "./kernel/entitlement-store";
import { loaderFor, type CommitContext, type ValidateContext } from "./kernel/import-loader-registry";
import { createCaller } from "./root";
import { addMember, sessionOf, type Member } from "./test-support";
import "./wiring";

/*
 * Legacy dates are the organization's (NF-33, Q-05): an import refuses a date after the organization's today, and compares a
 * stored reading's date in the organization's zone. The organization is at UTC-12, whose tomorrow is never later than UTC's,
 * so a check against the UTC date would let it through.
 */

const BEHIND = "Etc/GMT+12";
let t: TestDatabase;
let pool: ReturnType<typeof createDatabase>;
let owner: Member;
const org = tenants.a.id;
const admin = () => createCaller({ db: pool.db, session: sessionOf(owner) });

beforeAll(async () => {
  t = await startTestDatabase();
  pool = createDatabase(t.urlFor("flowless_api"), { max: 4 });
  owner = await addMember(t, org, "owner");
  await setEntitlements(t.app, org, ["accounts", "tariffs", "billing", "payments", "metering"]);
});
afterAll(async () => {
  await pool?.close();
  await t?.stop();
});

const zone = async (timeZone: string) => {
  const found = (await admin().config.list()).find((s) => s.key === "kernel.regional")!;
  await admin().config.set({ key: "kernel.regional", value: { timeZone, locale: "en-KE" }, expectedVersion: found.latestVersion });
};

describe("dates in an import", () => {
  it("refuses a date after the organization's today in every loader that takes one", async () => {
    await zone(BEHIND);
    const tomorrow = addDays(todayIn(BEHIND), 1);
    const columns: [string, string[]][] = [
      ["accounts", ["opened_date"]],
      ["meters", ["installed_at", "removed_at"]],
      ["last_readings", ["read_at"]],
      ["reading_history", ["read_at"]],
      ["opening_balances", ["cutover_date"]],
      ["invoice_history", ["issue_date"]],
      ["adjustment_history", ["adjustment_date"]],
      ["payment_history", ["paid_at"]],
    ];
    for (const [entity, dates] of columns) {
      const result = await withTenant(pool.db, org, async (tx) => {
        const ctx: ValidateContext = { tx, organizationId: org, batchId: randomUUID(), exists: async () => false, staged: async () => null, resolve: async () => null };
        return loaderFor(entity)!.validate(Object.fromEntries([["legacy_id", "1"], ...dates.map((d) => [d, tomorrow])]), ctx);
      });
      const messages = result.ok ? [] : result.errors.map((e) => e.message);
      for (const d of dates) expect(messages, entity).toContain(`${d} is in the future`);
    }
  });

  it("dates the trusted last reading in the organization's zone when older history is added", async () => {
    await zone("Africa/Nairobi");
    const meter = (await admin().metering.meters.register({ serial: `H-${randomUUID().slice(0, 6)}`, dialDigits: 5 })).meter;
    const customer = await admin().accounts.customers.create({ type: "person", name: "Holder" });
    const account = await admin().accounts.create({ customerId: customer.id });
    const sp = await admin().accounts.servicePoints.create({ accountId: account.id, address: "Plot 1" });
    await admin().metering.installations.install({ meterId: meter.id, servicePointId: sp.id, installedAt: new Date("2025-01-01T08:00:00Z"), initialReading: { value: 100 } });
    // The last reading: 00:30 on 1 March 2026 in Nairobi, 28 February in UTC.
    await admin().metering.readings.record({ meterId: meter.id, value: 200, readAt: new Date("2026-02-28T21:30:00Z"), source: "technician" });
    const history = (readAt: string, value: number) =>
      withTenant(pool.db, org, async (tx) => {
        const env = importEnv(tx, org, { userId: owner.userId });
        const ctx: CommitContext = { tx, organizationId: org, batchId: randomUUID(), source: "migration", actorUserId: owner.userId, env, resolve: async () => meter.id };
        return loaderFor("reading_history")!.commit(tx, [{ rowNumber: 1, legacyId: readAt, mapped: { meter: "m", value, readAt, quality: "good", voided: false, purpose: "routine" } }], ctx);
      });
    // 28 February is older than it; 1 March is not.
    expect(await history("2026-02-28", 190)).toEqual([expect.objectContaining({ flowlessId: expect.any(String) })]);
    expect(await history("2026-03-01", 195)).toEqual([expect.objectContaining({ error: expect.stringContaining("(200 on 2026-03-01)") })]);
    // The same row again is found, not written twice.
    expect(await history("2026-02-28", 190)).toEqual([expect.objectContaining({ flowlessId: expect.any(String) })]);
    expect((await admin().metering.readings.list({ meterId: meter.id })).filter((r) => r.value === 190)).toHaveLength(1);
  });
});
