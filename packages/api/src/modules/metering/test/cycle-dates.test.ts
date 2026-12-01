import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ago, setupMeteringEnv, type MeteringEnv } from "./test-support";

/* A reading's cycle is a calendar month of the organization (M-03, M-11), not of the database session (UTC). */

let env: MeteringEnv;
beforeAll(async () => {
  env = await setupMeteringEnv();
});
afterAll(() => env?.t.stop());

describe("the cycle of a customer's reading (organization time zone)", () => {
  it("includes a meter reader's reading taken in the first hours of the month", async () => {
    const m = await env.installedMeter(100);
    // 00:30 and 01:30 on the 1st of a past month in Nairobi (the default zone): still the previous month in UTC.
    const day = ago(40);
    const first = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1);
    const at = (minutes: number) => new Date(first - 3 * 3_600_000 + minutes * 60_000);
    await env.technician().metering.readings.record({ meterId: m.meter.id, value: 190, readAt: at(30), source: "technician" });
    const { reading } = await env.admin.metering.readings.record({ id: randomUUID(), meterId: m.meter.id, value: 190, readAt: at(90), source: "customer" });
    // Compared with the reader's and kept beside it; without the comparison it would stand by itself.
    expect(reading).toMatchObject({ cleared: false, flags: expect.arrayContaining(["AGREES_WITH_STAFF"]) });
  });
});
