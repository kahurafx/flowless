import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addMember, callerFor, type Member } from "../test-support";

/*
 * The organization's date, not the UTC one (NF-33): the exception summary's days (X-02) and an export's file name (X-03).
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
});
