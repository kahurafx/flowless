import { addDays, startOfDayIn, todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rulesSchema } from "../rules";
import { rulesSetting } from "../settings";
import { setupCollectionsEnv, type CollectionsEnv } from "./test-support";

/*
 * A task closed or raised "today" is dated in the organization's zone (NF-33): the repeat-after wait (D-01, D-02) and the
 * worklist's date filter (X-01). The organization is put in whichever of UTC+14 and UTC-12 is on another date than UTC at
 * this hour.
 */

const ZONE = new Date().getUTCHours() >= 10 ? "Pacific/Kiritimati" : "Etc/GMT+12";
const WAIT = 10;

let env: CollectionsEnv;
beforeAll(async () => {
  env = await setupCollectionsEnv();
  for (const [key, value] of [
    ["kernel.regional", { timeZone: ZONE, locale: "en-KE" }],
    [rulesSetting.key, rulesSchema.parse({ enabled: true, stages: [{ key: "visit", name: "visit", action: "collector_task", minDaysOverdue: 30, repeatAfterDays: WAIT }] })],
  ] as const) {
    const found = (await env.admin.config.list()).find((s) => s.key === key)!;
    await env.admin.config.set({ key, value, expectedVersion: found.latestVersion });
  }
});
afterAll(() => env?.t.stop());

describe("collection tasks are dated in the organization's zone", () => {
  it("filters the worklist and counts the repeat-after days from the organization's date", async () => {
    const col = env.admin.collections;
    const a = await env.account();
    await env.bill(a.id);
    const today = todayIn(ZONE);
    expect(today).not.toBe(new Date().toISOString().slice(0, 10));
    // Far enough ahead to be overdue.
    await col.runs.evaluate({ asOf: addDays(today, 35) });
    const [task] = await col.tasks.list({ accountId: a.id, limit: 5, offset: 0 });

    // Raised today there: 0 days old, whichever day UTC is on.
    expect(task!.ageDays).toBe(0);
    const worklistAge = async () => (await env.admin.reports.run({ key: "collections.collector_worklist", params: {} })).rows.find((r) => r.taskId === task!.id)?.ageDays;
    expect(await worklistAge()).toBe(0);

    const raisedFrom = async (day: string) => (await env.admin.reports.run({ key: "collections.collector_worklist", params: { raisedFrom: day } })).rows.map((r) => r.taskId);
    expect(await raisedFrom(today)).toContain(task!.id);
    expect(await raisedFrom(addDays(today, 1))).not.toContain(task!.id);

    await col.tasks.complete({ id: task!.id, outcome: "unreachable", note: "Gate locked" });
    // The bill is dated today there, so ask as of days when it is overdue and the wait is what decides.
    const found = (await env.admin.config.list()).find((s) => s.key === rulesSetting.key)!;
    await env.admin.config.set({ key: rulesSetting.key, value: rulesSchema.parse({ enabled: true, stages: [{ key: "visit", name: "visit", action: "collector_task", minDaysOverdue: 1, repeatAfterDays: WAIT }] }), expectedVersion: found.latestVersion });
    const disposition = async (asOf: string) => (await col.runs.preview({ asOf })).hits.find((h) => h.accountId === a.id)?.disposition;
    expect(await disposition(addDays(today, WAIT - 1))).toBe("wait");
    expect(await disposition(addDays(today, WAIT))).toBe("create");
  });

  it("ages a task in the organization's calendar days, not in periods of 24 hours (D-01)", async () => {
    const a = await env.account();
    await env.bill(a.id);
    const today = todayIn(ZONE);
    await env.admin.collections.runs.evaluate({ asOf: addDays(today, 35) });
    const [task] = await env.admin.collections.tasks.list({ accountId: a.id, limit: 5, offset: 0 });
    // Raised one minute before today began there: less than 24 hours ago, and yesterday. (Owner only: the log guards the row.)
    const raised = new Date(startOfDayIn(today, ZONE).getTime() - 60_000);
    await env.t.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update collections.collection_task set created_at = ${raised.toISOString()}::timestamptz where id = ${task!.id}`);
    });
    expect(await env.admin.collections.tasks.get({ id: task!.id })).toMatchObject({ ageDays: 1 });
    const rows = (await env.admin.reports.run({ key: "collections.collector_worklist", params: {} })).rows;
    expect(rows.find((r) => r.taskId === task!.id)).toMatchObject({ ageDays: 1 });
  });
});
