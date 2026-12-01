import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { addDays, startOfDayIn, todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addMember, callerFor, type Member } from "../test-support";

/*
 * The organization's date, not the UTC one (NF-33): the exception summary's days and ages (X-02, NF-24) and an export's
 * file name (X-03).
 * The organization is put in whichever of UTC+14 and UTC-12 is on another date than UTC at this hour.
 */

const ZONE = new Date().getUTCHours() >= 10 ? "Pacific/Kiritimati" : "Etc/GMT+12";

let t: TestDatabase;
let owner: Member;
beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, tenants.a.id, "owner");
  const regional = (await callerFor(t, owner).config.list()).find((s) => s.key === "kernel.regional")!;
  await callerFor(t, owner).config.set({ key: "kernel.regional", value: { ...(regional.value as object), timeZone: ZONE }, expectedVersion: regional.latestVersion });
});
afterAll(() => t?.stop());

describe("the organization's date in the kernel", () => {
  it("counts exceptions on the organization's days and names an export with its date", async () => {
    await t.admin.execute(sql`insert into kernel.exception (organization_id, type, source, title, detail, subject_kind, subject_ref, raised_at)
      values (${tenants.a.id}, 'JOB_FAILURE', 'kernel', 'A', 'A', 'job', 'a', now())`);
    const today = todayIn(ZONE);
    expect(today).not.toBe(new Date().toISOString().slice(0, 10));

    const summary = await callerFor(t, owner).exceptions.summary();
    expect(summary.days).toHaveLength(30);
    expect(summary.days.at(-1)).toEqual({ day: today, raised: 1, resolved: 0 });

    const file = await callerFor(t, owner).reports.export({ key: "kernel.exceptions", format: "csv" });
    expect(file.filename).toBe(`kernel.exceptions-${today}.csv`);
  });

  // Raised a minute before a midnight: one calendar day older than the whole 24-hour periods that have passed.
  it("ages exceptions by the organization's calendar days, in the summary and the report", async () => {
    const lateOn = (daysAgo: number) => new Date(startOfDayIn(addDays(todayIn(ZONE), 1 - daysAgo), ZONE).getTime() - 60_000).toISOString();
    for (const [type, daysAgo] of [["LOW_STOCK", 1], ["REVENUE_CASE", 2], ["NO_BASELINE", 7]] as const) {
      await t.admin.execute(sql`insert into kernel.exception (organization_id, type, source, title, detail, subject_kind, subject_ref, raised_at)
        values (${tenants.a.id}, ${type}, 'kernel', 'A', 'A', 'job', ${type}, ${lateOn(daysAgo)}::timestamptz)`);
    }

    const { open } = await callerFor(t, owner).exceptions.summary();
    const bucketOf = (type: string) => open.find((r) => r.type === type)?.bucket;
    expect([bucketOf("LOW_STOCK"), bucketOf("REVENUE_CASE"), bucketOf("NO_BASELINE")]).toEqual(["fresh", "ageing", "overdue"]);

    const report = await callerFor(t, owner).reports.run({ key: "kernel.exceptions", params: { groupBy: ["type", "age"], measures: ["oldestDays"] } });
    const row = (type: string) => report.rows.find((r) => r.type === type);
    expect(row("LOW_STOCK")).toMatchObject({ age: "1-7 days", oldestDays: 1 });
    expect(row("REVENUE_CASE")).toMatchObject({ age: "1-7 days", oldestDays: 2 });
    expect(row("NO_BASELINE")).toMatchObject({ age: "7-30 days", oldestDays: 7 });
  });
});
