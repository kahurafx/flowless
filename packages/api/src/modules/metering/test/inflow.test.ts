import { withTenant } from "@flowless/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bulkInflow, dmasWithBulkMeters } from "../index";
import { ago, expectCode, setupMeteringEnv, type MeteringEnv } from "./test-support";

let env: MeteringEnv;
beforeAll(async () => {
  env = await setupMeteringEnv();
});
afterAll(async () => {
  await env?.t.stop();
});

const day = (n: number) => ago(n).toISOString().slice(0, 10);
const inflow = (dmaId: string, from: number, to: number) => withTenant(env.t.app, env.orgA, (tx) => bulkInflow(tx, { dmaId, from: day(from), to: day(to) }));

async function newDma() {
  const scheme = (await env.admin.hierarchy.areas()).find((a) => a.level === "scheme")!;
  return (await env.admin.hierarchy.createArea({ level: "dma", code: `D-${randomUUID().slice(0, 5)}`, name: "DMA", parentId: scheme.id })).id;
}

/** A bulk meter on a DMA, installed on its own service point with an initial reading `installedDaysAgo` days ago. */
async function bulkMeter(dmaId: string, direction: "inlet" | "outlet" | undefined, installedDaysAgo: number, initial: number) {
  const m = (await env.admin.metering.meters.register({ serial: `BK-${randomUUID().slice(0, 6)}`, dialDigits: 8, kind: "bulk", dmaId, ...(direction ? { direction } : {}) })).meter;
  const sp = await env.newServicePoint();
  await env.admin.metering.installations.install({ meterId: m.id, servicePointId: sp.servicePointId, installedAt: ago(installedDaysAgo), initialReading: { value: initial } });
  return m;
}
const read = (meterId: string, value: number, daysAgo: number) => env.technician().metering.readings.record({ meterId, value, readAt: ago(daysAgo), source: "technician" });

describe("meter direction (R-01)", () => {
  it("defaults a bulk meter to an inlet, accepts an outlet, and refuses a direction on a customer meter", async () => {
    const dma = await newDma();
    const inlet = (await env.admin.metering.meters.register({ serial: `IN-${randomUUID().slice(0, 5)}`, dialDigits: 6, kind: "bulk", dmaId: dma })).meter;
    const outlet = (await env.admin.metering.meters.register({ serial: `OUT-${randomUUID().slice(0, 5)}`, dialDigits: 6, kind: "bulk", dmaId: dma, direction: "outlet" })).meter;
    expect(inlet.direction).toBe("inlet");
    expect(outlet.direction).toBe("outlet");
    const customer = await env.newMeter();
    expect(customer.direction).toBeNull();
    await expectCode(env.admin.metering.meters.register({ serial: `CX-${randomUUID().slice(0, 5)}`, dialDigits: 6, direction: "outlet" }), "BAD_REQUEST", /direction/);
    const listed = (await env.admin.metering.meters.list({ kind: "bulk" })).meters;
    expect(listed.find((m) => m.id === outlet.id)?.direction).toBe("outlet");
    expect((await withTenant(env.t.app, env.orgA, (tx) => dmasWithBulkMeters(tx))).find((d) => d.dmaId === dma)).toEqual({ dmaId: dma, inlets: 0, outlets: 0, registeredInlets: 1, registeredOutlets: 1 });
  });

  it("replays a register request made without a direction", async () => {
    const dma = await newDma();
    const id = randomUUID();
    const input = { id, serial: `RP-${randomUUID().slice(0, 5)}`, dialDigits: 6, kind: "bulk" as const, dmaId: dma };
    await env.admin.metering.meters.register(input);
    expect(await env.admin.metering.meters.register(input)).toMatchObject({ replayed: true });
  });
});

describe("bulkInflow (R-01, M-12)", () => {
  it("nets the outlets off the inlets and pro-rates per day across a window inside the readings", async () => {
    const dma = await newDma();
    const inlet = await bulkMeter(dma, undefined, 60, 1_000);
    await read(inlet.id, 4_000, 30); // 100 a day
    await read(inlet.id, 6_900, 1);
    const outlet = await bulkMeter(dma, "outlet", 60, 0);
    await read(outlet.id, 2_950, 1); // 50 a day
    const r = await inflow(dma, 40, 21); // 20 days
    expect(r.meters.find((m) => m.meterId === inlet.id)).toMatchObject({ volume: 2_000, coveredDays: 20, direction: "inlet", flags: [], spanFrom: day(60), spanTo: day(1) });
    expect(r.meters.find((m) => m.meterId === outlet.id)).toMatchObject({ volume: 1_000, direction: "outlet" });
    expect(r).toMatchObject({ inlet: 2_000, outlet: 1_000, net: 1_000, complete: true });
  });

  it("never uses an estimate as a baseline", async () => {
    const dma = await newDma();
    const m = await bulkMeter(dma, undefined, 60, 1_000);
    await read(m.id, 4_000, 30);
    await env.admin.metering.readings.recordEstimate({ meterId: m.id, value: 99_999, readAt: ago(10) });
    const r = await inflow(dma, 40, 21);
    expect(r.meters[0]).toMatchObject({ volume: 1_100, coveredDays: 11, flags: ["stale"] });
    expect(r.meters[0]!.spanTo).toBe(day(30));
  });

  it("flags a meter with no actual reading, or only its initial one, and is not complete", async () => {
    const dma = await newDma();
    const bare = (await env.admin.metering.meters.register({ serial: `NR-${randomUUID().slice(0, 5)}`, dialDigits: 6, kind: "bulk", dmaId: dma })).meter;
    const single = await bulkMeter(dma, undefined, 20, 10);
    const r = await inflow(dma, 40, 21);
    expect(r.meters.find((m) => m.meterId === bare.id)).toMatchObject({ volume: 0, flags: ["no_actual_reading"], spanFrom: null });
    expect(r.meters.find((m) => m.meterId === single.id)?.flags).toContain("single_reading");
    expect(r.complete).toBe(false);
  });

  it("counts both meters across a meter change, each for the part of the window it covered", async () => {
    const dma = await newDma();
    const oldMeter = await bulkMeter(dma, undefined, 60, 1_000);
    await read(oldMeter.id, 4_000, 30);
    const newMeter = (await env.admin.metering.meters.register({ serial: `NW-${randomUUID().slice(0, 5)}`, dialDigits: 8, kind: "bulk", dmaId: dma })).meter;
    await env.supervisor().metering.installations.replace({ oldMeterId: oldMeter.id, newMeterId: newMeter.id, replacedAt: ago(10), reason: "Worn", finalReading: { value: 6_000 }, initialReading: { value: 0 } });
    await read(newMeter.id, 900, 1);
    const r = await inflow(dma, 40, 2); // 39 days at 100 a day
    expect(r.meters.find((m) => m.meterId === oldMeter.id)?.volume).toBe(3_100);
    expect(r.meters.find((m) => m.meterId === newMeter.id)?.volume).toBe(800);
    expect(r.net).toBe(3_900);
    // Neither meter covers the window alone; together at one service point they do, so the DMA is complete and counts one inlet.
    expect(r.complete).toBe(true);
    expect(r.meters.find((m) => m.meterId === oldMeter.id)).toMatchObject({ installed: false });
    expect(r.meters.find((m) => m.meterId === newMeter.id)).toMatchObject({ installed: true });
    expect((await withTenant(env.t.app, env.orgA, (tx) => dmasWithBulkMeters(tx))).find((d) => d.dmaId === dma)).toEqual({ dmaId: dma, inlets: 1, outlets: 0, registeredInlets: 2, registeredOutlets: 0 });
  });

  it("refuses a replacement of a different kind, DMA or direction, so a bulk volume never silently disappears", async () => {
    const dma = await newDma();
    const other = await newDma();
    const old = await bulkMeter(dma, undefined, 60, 1_000);
    const reg = async (over: Record<string, unknown>) => (await env.admin.metering.meters.register({ serial: `RP-${randomUUID().slice(0, 6)}`, dialDigits: 8, ...over })).meter;
    const replace = (newMeterId: string) => env.supervisor().metering.installations.replace({ oldMeterId: old.id, newMeterId, replacedAt: ago(5), reason: "Worn", finalReading: { value: 2_000 }, initialReading: { value: 0 } });
    await expectCode(replace((await reg({})).id), "PRECONDITION_FAILED", /same kind, DMA and direction/);
    await expectCode(replace((await reg({ kind: "bulk", dmaId: other })).id), "PRECONDITION_FAILED", /same kind, DMA and direction/);
    await expectCode(replace((await reg({ kind: "bulk", dmaId: dma, direction: "outlet" })).id), "PRECONDITION_FAILED", /same kind, DMA and direction/);
    expect((await env.admin.metering.meters.get({ meterId: old.id })).meter.status).toBe("installed");
    await replace((await reg({ kind: "bulk", dmaId: dma })).id);
  });

  it("does not see another organization's meters", async () => {
    const dma = await newDma();
    await bulkMeter(dma, undefined, 60, 1_000);
    const other = await withTenant(env.t.app, env.orgB, (tx) => bulkInflow(tx, { dmaId: dma, from: day(40), to: day(21) }));
    expect(other.meters).toEqual([]);
    expect(await withTenant(env.t.app, env.orgB, (tx) => dmasWithBulkMeters(tx))).toEqual([]);
  });
});
