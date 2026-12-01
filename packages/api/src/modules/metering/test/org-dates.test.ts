import { withTenant } from "@flowless/db";
import { addDays, startOfDayIn, todayIn } from "@flowless/shared-types";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { consumers } from "../../../wiring";
import { registerClosedPeriodSource } from "../../tariffs";
import { customerReadings } from "../customer-readings";
import { initialReadingSource } from "../ports";
import { readingCountsByAccount } from "../reads";
import { setupMeteringEnv, type MeteringEnv } from "./test-support";

/*
 * A reading's date is the organization's (NF-33), not the UTC one: the closed period (M-11), the portal's held periods
 * (U-03), the readings counted for a parallel run (Q-10), the reports (X-01) and the bulk schedule (M-12). The instants
 * are fixed: 00:30 on 1 March 2026 in Nairobi (the default zone) is 28 February in UTC.
 */

const FIRST_HOUR = new Date("2026-02-28T21:30:00Z");

let env: MeteringEnv;
beforeAll(async () => {
  env = await setupMeteringEnv();
});
afterAll(() => env?.t.stop());

const setting = async (key: string, value: object) => {
  const found = (await env.admin.config.list()).find((s) => s.key === key)!;
  await env.admin.config.set({ key, value, expectedVersion: found.latestVersion });
};

/** A customer meter installed in 2025 with an initial reading of 100. */
async function meterSince2025() {
  const meter = await env.newMeter();
  const sp = await env.newServicePoint();
  await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: sp.servicePointId, installedAt: new Date("2025-01-01T08:00:00Z"), initialReading: { value: 100 } });
  return { meter, ...sp };
}

const read = (meterId: string, value: number, readAt: Date, source: "office" | "technician" | "customer" = "technician") =>
  env.admin.metering.readings.record({ id: randomUUID(), meterId, value, readAt, source });

describe("a reading taken in the first hour of the organization's day", () => {
  it("is not in the period that closed the day before (M-11)", async () => {
    const m = await meterSince2025();
    registerClosedPeriodSource(async () => new Date("2026-02-28T00:00:00Z"));
    try {
      const last = await read(m.meter.id, 110, new Date("2026-02-28T20:30:00Z")); // 23:30 on 28 February
      expect(last.reading.flags).toContain("CLOSED_PERIOD");
      const first = await read(m.meter.id, 120, FIRST_HOUR);
      expect(first.reading.flags).not.toContain("CLOSED_PERIOD");
    } finally {
      registerClosedPeriodSource(null);
    }
  });

  it("belongs to the holder of that date, is counted in its month and dates the start of the account (U-03, Q-10, C-06)", async () => {
    const m = await meterSince2025();
    const { reading } = await read(m.meter.id, 120, FIRST_HOUR, "customer");
    const held = (validFrom: string, validTo: string | null) =>
      withTenant(env.t.app, env.orgA, (tx) => customerReadings(tx, [{ accountId: m.accountId, current: true, periods: [{ validFrom, validTo }] }]));
    expect((await held("2026-03-01", null)).map((r) => r.id)).toEqual([reading.id]);
    expect(await held("2025-01-01", "2026-03-01")).toEqual([]);

    const counted = (from: string, to: string) => withTenant(env.t.app, env.orgA, (tx) => readingCountsByAccount(tx, { from, to, accountIds: [m.accountId] }));
    expect((await counted("2026-03-01", "2026-03-31")).get(m.accountId)).toBe(1);
    expect((await counted("2026-02-01", "2026-02-28")).get(m.accountId)).toBeUndefined();

    const other = await env.newMeter();
    const sp = await env.newServicePoint();
    await env.admin.metering.installations.install({ meterId: other.id, servicePointId: sp.servicePointId, installedAt: FIRST_HOUR, initialReading: { value: 5 } });
    expect(await withTenant(env.t.app, env.orgA, (tx) => initialReadingSource(tx, env.orgA, sp.accountId))).toMatchObject({ detail: "Reading 5 on 2026-03-01" });
  });

  it("is reported on the organization's date and month, whatever the caller sends (X-01)", async () => {
    const m = await meterSince2025();
    await read(m.meter.id, 130, FIRST_HOUR);
    await env.admin.metering.attempts.record({ servicePointId: m.servicePointId, outcome: "locked_premises", attemptedAt: FIRST_HOUR });
    const tech = env.members.admin.userId;
    const run = async (key: string, params: Record<string, unknown>) => (await env.admin.reports.run({ key, params })).rows;
    const march = { from: "2026-03-01", to: "2026-03-01" };
    const february = { from: "2026-02-28", to: "2026-02-28" };
    const visits = (range: object) => run("metering.readings_by_outcome", { groupBy: ["month"], measures: ["visits"], outcome: "locked_premises", ...range });
    expect(await visits(march)).toEqual([{ month: "2026-03", visits: 1 }]);
    expect(await visits(february)).toEqual([]);
    const quality = (range: object, extra: object = {}) => run("metering.reader_quality", { groupBy: ["month"], measures: ["readings"], readerUserId: tech, ...range, ...extra });
    const before = await quality(march);
    expect(before).toEqual([expect.objectContaining({ month: "2026-03" })]);
    // A zone sent by the caller changes nothing.
    expect(await quality(march, { timeZone: "UTC", organizationTimeZone: "UTC" })).toEqual(before);

    // It is the organization's setting that counts.
    await setting("kernel.regional", { timeZone: "UTC", locale: "en-KE" });
    try {
      expect(await visits(march)).toEqual([]);
      expect(await visits(february)).toEqual([{ month: "2026-02", visits: 1 }]);
    } finally {
      await setting("kernel.regional", { timeZone: "Africa/Nairobi", locale: "en-KE" });
    }
  });

  it("names the organization's date on a message about it", async () => {
    await setEntitlements(env.t.app, env.orgA, ["accounts", "tariffs", "metering", "billing"]);
    try {
      // A late reading of a closed period asks Billing for a correction (B-14); the item names the reading's date.
      const m = await meterSince2025();
      const { reading } = await read(m.meter.id, 140, FIRST_HOUR);
      const consumer = consumers.find((c) => c.name === "billing.correction_needed_on_reading")!;
      await withTenant(env.t.app, env.orgA, (tx) =>
        consumer.handle({ tx, organizationId: env.orgA, replay: false } as never, {
          readingId: reading.id, accountId: m.accountId, readAt: FIRST_HOUR.toISOString(), purpose: "routine", source: "technician", cleared: true, flags: ["CLOSED_PERIOD"], replacesReadingId: null,
        } as never),
      );
      const raised = await env.t.admin.execute<{ detail: string }>(sql`select detail from kernel.exception where detail like '%arrived for a closed period%'`);
      expect(raised.map((r) => r.detail).join()).toContain("A reading dated 2026-03-01");

      // Accepting a customer's reading (M-03) notes the day the dial was read.
      const n = await meterSince2025();
      await read(n.meter.id, 160, new Date("2026-02-28T21:10:00Z"));
      const customer = await read(n.meter.id, 130, FIRST_HOUR, "customer");
      const [open] = (await env.admin.metering.disagreements.list({ state: "open" })).filter((c) => c.accountId === n.accountId);
      expect(customer.reading.cleared).toBe(false);
      // A case's age counts the organization's days: opened a minute before today began there, it is one day old.
      const openedAt = new Date(startOfDayIn(todayIn("Africa/Nairobi"), "Africa/Nairobi").getTime() - 60_000);
      await env.t.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`update metering.reading_disagreement set opened_at = ${openedAt.toISOString()}::timestamptz where id = ${open!.id}`);
      });
      expect(await env.admin.metering.disagreements.get({ id: open!.id })).toMatchObject({ ageDays: 1 });
      expect((await env.admin.metering.disagreements.list({ state: "open" })).find((c) => c.id === open!.id)).toMatchObject({ ageDays: 1 });

      const done = await env.admin.metering.disagreements.acceptCustomer({ id: open!.id, reason: "Photo" });
      const [row] = await env.t.admin.execute<{ note: string }>(sql`select note from metering.reading where id = ${done.resultReadingId}`);
      expect(row!.note).toContain("dial read 2026-03-01");
    } finally {
      await setEntitlements(env.t.app, env.orgA, ["accounts", "metering"]);
    }
  });
});

describe("the bulk meter schedule (M-12)", () => {
  async function bulk(code: string, schedule: object) {
    const scheme = await env.admin.hierarchy.createArea({ level: "scheme", code: `S-${code}`, name: code });
    const zone = await env.admin.hierarchy.createArea({ level: "zone", code: `Z-${code}`, name: code, parentId: scheme.id });
    const dma = await env.admin.hierarchy.createArea({ level: "dma", code, name: code, parentId: zone.id });
    const meter = (await env.admin.metering.meters.register({ serial: `B-${randomUUID().slice(0, 6)}`, dialDigits: 8, kind: "bulk", dmaId: dma.id, direction: "inlet" })).meter;
    const sp = await env.newServicePoint();
    await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: sp.servicePointId, installedAt: new Date("2025-01-01T08:00:00Z"), initialReading: { value: 100 } });
    await setting("metering.bulk_schedules", { schedules: [{ dmaId: dma.id, ...schedule }] });
    return meter;
  }
  const dueOf = async (meterId: string, asOf?: string) => (await env.admin.metering.bulk.schedule(asOf ? { asOf } : undefined)).find((d) => d.meterId === meterId);

  it("counts from the organization's date of the last reading, with reading jobs off too", async () => {
    const meter = await bulk("DMA-OFF", { everyDays: 30, startDate: "2026-01-01" });
    await read(meter.id, 200, FIRST_HOUR);
    expect(await dueOf(meter.id, "2026-04-30")).toMatchObject({ dueDate: "2026-03-31", mode: "off" });
  });

  it("is due as of the organization's today when no date is named", async () => {
    // Whichever of UTC+14 and UTC-12 is on another date than UTC at this hour.
    const zone = new Date().getUTCHours() >= 10 ? "Pacific/Kiritimati" : "Etc/GMT+12";
    await setting("kernel.regional", { timeZone: zone, locale: "en-KE" });
    try {
      const today = todayIn(zone);
      const utc = new Date().toISOString().slice(0, 10);
      // Ahead of UTC: due from today there (not yet in UTC). Behind: due from tomorrow there (already today in UTC).
      const ahead = today > utc;
      const meter = await bulk("DMA-TODAY", { everyDays: 30, startDate: ahead ? today : addDays(today, 1) });
      expect(await dueOf(meter.id)).toMatchObject({ due: ahead });
    } finally {
      await setting("kernel.regional", { timeZone: "Africa/Nairobi", locale: "en-KE" });
    }
  });
});
