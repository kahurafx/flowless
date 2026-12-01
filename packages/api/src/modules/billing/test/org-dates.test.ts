import { createDatabase, withTenant } from "@flowless/db";
import { addDays, todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaller } from "../../../root";
import { sessionOf } from "../../../test-support";
import { customerAccountPosition, customerInvoices } from "..";
import { setupBillingEnv, type BillingEnv } from "./test-support";

/*
 * Postings carry the organization's calendar date, so "today" in what is derived from them is the organization's too, not the
 * database's `current_date` or the UTC date (B-11, B-17, P-04, U-04). Those differ for the first hours of every day east of
 * UTC. So that they differ whenever this runs, the organization is at UTC+14 and the database session at UTC-12; for the UTC
 * date the organization moves to whichever of the two is on another day than UTC at this hour.
 */

const ZONE = "Pacific/Kiritimati";
const BILL = 102_900n;
let env: BillingEnv;
let pool: ReturnType<typeof createDatabase>;
beforeAll(async () => {
  env = await setupBillingEnv();
  await moveTo(ZONE);
  const [row] = await env.rows<{ name: string }>(sql`select current_database() as name`);
  await env.t.admin.execute(sql.raw(`alter database "${row!.name}" set timezone = 'Etc/GMT+12'`));
  // The setting applies to connections opened from now on.
  pool = createDatabase(env.t.urlFor("flowless_api"), { max: 2 });
});
const moveTo = async (timeZone: string) => {
  const regional = (await env.admin.config.list()).find((s) => s.key === "kernel.regional")!;
  await env.admin.config.set({ key: "kernel.regional", value: { ...(regional.value as object), timeZone }, expectedVersion: regional.latestVersion });
};
const scopeOf = (accountId: string) => ({ accountId, customerIds: [], periods: [{ validFrom: "2020-01-01", validTo: null }] });
afterAll(async () => {
  await pool?.close();
  await env?.t.stop();
});

describe("today is the organization's date", () => {
  it("ages, shows the customer and marks overdue a bill dated today there", async () => {
    const today = todayIn(ZONE);
    const accountId = env.newAccount();
    const issued = await env.admin.billing.invoices.issueUsage(env.usage(accountId) as never);
    if (issued.outcome !== "issued") throw new Error(issued.outcome);
    // Issued and due yesterday there, a day the database session has not passed.
    const yesterday = addDays(today, -1);
    await env.t.admin.execute(sql`update billing.document set issued_on = ${yesterday}::date, due_on = ${yesterday}::date where id = ${issued.document.id}`);
    const [db] = await withTenant(pool.db, env.orgA, (tx) => tx.execute<{ day: string }>(sql`select current_date::text as day`));
    expect(db!.day < today).toBe(true);

    const admin = createCaller({ db: pool.db, session: sessionOf(env.members.admin) });
    const aging = await admin.reports.run({ key: "billing.receivables_aging", params: { groupBy: ["accountId", "bucket"] } });
    expect(aging.rows).toEqual([expect.objectContaining({ accountId, bucket: "0-30", outstanding: BILL })]);

    const scope = scopeOf(accountId);
    const position = await withTenant(pool.db, env.orgA, (tx) => customerAccountPosition(tx, scope));
    expect(position).toMatchObject({ asOf: today, balance: BILL, dueNow: BILL });
    expect(position.ageing["0-30"]).toBe(BILL);
    const bills = await withTenant(pool.db, env.orgA, (tx) => customerInvoices(tx, [scope], { limit: 10, offset: 0 }));
    expect(bills.map((b) => b.status)).toEqual(["overdue"]);
  });

  it("dates the customer's position by the organization, not by UTC", async () => {
    const zone = new Date().getUTCHours() >= 10 ? ZONE : "Etc/GMT+12";
    await moveTo(zone);
    expect(todayIn(zone)).not.toBe(todayIn("UTC"));
    const position = await withTenant(pool.db, env.orgA, (tx) => customerAccountPosition(tx, scopeOf(env.newAccount())));
    expect(position.asOf).toBe(todayIn(zone));
  });

  it("filters the revenue case register by the day a case was opened there (X-01, B-18)", async () => {
    const utc = () => new Date().toISOString().slice(0, 10);
    const zone = new Date().getUTCHours() >= 10 ? ZONE : "Etc/GMT+12";
    await moveTo(zone);
    const today = todayIn(zone);
    expect(today).not.toBe(utc());
    const id = randomUUID();
    await env.admin.billing.cases.open({ id, kind: "unbilled_account", accountId: env.newAccount(), title: "Opened today" });
    const opened = async (day: string) => (await env.admin.reports.run({ key: "billing.revenue_cases", params: { from: day, to: day } })).rows.map((r) => r.caseId);
    expect(await opened(today)).toContain(id);
    expect(await opened(addDays(today, 1))).not.toContain(id);
    expect(await opened(addDays(today, -1))).not.toContain(id);
  });
});
