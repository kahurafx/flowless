import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drainOutbox } from "../../../kernel/events";
import { runJobs } from "../../../kernel/jobs";
import { consumers, jobs } from "../../../wiring";
import { scheduleNrw } from "../index";
import { at, FEB, setupNrwEnv, type NrwEnv } from "./test-support";

// B-14 and R-01: a corrected reading, a voided correction and a re-bill reach the water balance, through the outbox consumer and through the schedule.

let env: NrwEnv;
beforeAll(async () => {
  env = await setupNrwEnv();
});
afterAll(() => env?.t.stop());
// Ordinary bills queue grouped jobs due at the end of the hour: one left by an earlier test must not run inside a later one.
beforeEach(() => env.t.admin.execute(sql`delete from kernel.job where idempotency_key like 'nrw.recompute:hour:%'`));

const settle = async () => {
  await drainOutbox(env.t.app, consumers);
  for (let i = 0; i < 20; i++) if ((await runJobs(env.t.app, jobs, { batch: 50 })).claimed === 0) break;
};
const runs = async (dmaId: string) => Number((await env.t.admin.execute<{ n: string }>(sql`select count(*)::text n from nrw.balance_run where dma_id = ${dmaId} and window_from = ${FEB.from}`))[0]!.n);
const latest = async (dmaId: string) => (await env.admin.nrw.balance.list({})).find((b) => b.dmaId === dmaId)!;
const compute = async (dmaId: string) => (await env.admin.nrw.balance.compute({ dmaId, ...FEB })).balances[0]!;

/** A DMA with an inlet (1,000 units in February) and one metered account read 115 on 31 Jan and 130 on 27 Feb, billed 15 units for February. */
async function dmaWithBill() {
  const dma = await env.newDma("Corrected");
  const inlet = await env.bulkMeter(dma, "inlet", 5_000);
  await env.readBulk(inlet.meter.id, 6_000, "2025-02-28");
  const a = await env.newAccount(dma);
  const meter = (await env.admin.metering.meters.register({ serial: `C-${randomUUID().slice(0, 8)}`, dialDigits: 8 })).meter;
  await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: a.servicePointId, installedAt: at("2024-12-01"), initialReading: { value: 100 } });
  await env.admin.metering.readings.record({ meterId: meter.id, value: 115, readAt: at("2025-01-31"), source: "technician" });
  const last = await env.admin.metering.readings.record({ meterId: meter.id, value: 130, readAt: at("2025-02-27"), source: "technician" });
  const bill = await env.admin.billing.invoices.issueUsage(env.billInput(a, { period: "2025-02", reading: { dial: 130 }, readings: [{ period: "2025-01", kind: "actual", dial: 115 }] }) as never);
  if (bill.outcome !== "issued") throw new Error("expected an invoice");
  return { dma, a, meter, readingId: last.reading.id, invoiceId: bill.document.id };
}

describe("corrections reach the water balance (B-14, R-01)", () => {
  it("a reading corrected down and then up changes the billed units and the NRW volume, each through the outbox, with the history kept", async () => {
    const x = await dmaWithBill();
    await settle();
    expect(await compute(x.dma)).toMatchObject({ billedMeteredActual: "15.000", nrwVolume: "985.000" });
    expect(await runs(x.dma)).toBe(1);

    // Down: 125, so 10 units.
    const down = await env.admin.metering.readings.correct({ readingId: x.readingId, value: 125, source: "office", reason: "Misread" });
    const first = await env.admin.billing.corrections.post({ id: randomUUID(), accountId: x.a.accountId, period: "2025-02", evidence: { note: "Photo of the dial" } });
    expect(first.outcome).toBe("posted");
    await settle();
    expect(await latest(x.dma)).toMatchObject({ billedMeteredActual: "10.000", nrwVolume: "990.000" });
    expect(await runs(x.dma)).toBe(2);

    // Up: 133, so 18 units.
    await env.admin.metering.readings.correct({ readingId: down.reading.id, value: 133, source: "office", reason: "Misread again" });
    const second = await env.admin.billing.corrections.post({ id: randomUUID(), accountId: x.a.accountId, period: "2025-02", evidence: { note: "Photo of the dial" } });
    if (second.outcome !== "posted") throw new Error("expected a posted correction");
    await settle();
    expect(await latest(x.dma)).toMatchObject({ billedMeteredActual: "18.000", nrwVolume: "982.000" });
    expect(await runs(x.dma)).toBe(3);

    // The debit note voided: back to the 10 units the credit note left, and the history shows each state.
    await env.admin.billing.documents.void({ idempotencyKey: env.key("void"), documentId: second.documents[0]!.id, reason: "Test" });
    await settle();
    expect(await latest(x.dma)).toMatchObject({ billedMeteredActual: "10.000", nrwVolume: "990.000" });
    expect(await runs(x.dma)).toBe(4);

    // Nothing changed since: another pass adds nothing.
    await settle();
    expect(await runs(x.dma)).toBe(4);
  });

  it("a recompute checks overdue readings as of today, so an open bulk-reading exception keeps its age", async () => {
    const x = await dmaWithBill();
    const current = (await env.admin.config.list()).find((c) => c.key === "metering.bulk_schedules");
    await env.admin.config.set({ key: "metering.bulk_schedules", value: { schedules: [{ dmaId: x.dma, everyDays: 30, startDate: "2025-01-01" }] }, expectedVersion: current?.latestVersion ?? 0 });
    await compute(x.dma); // raises NRW_BULK_READING_MISSING (the schedule is long overdue today)
    const raised = () => env.t.admin.execute<{ status: string; raised_at: Date }>(sql`select status, raised_at from kernel.exception where type = 'NRW_BULK_READING_MISSING' and organization_id = ${env.orgA} and status in ('open', 'in_progress') order by raised_at`);
    const before = await raised();
    expect(before.length).toBeGreaterThan(0);
    await env.admin.metering.readings.correct({ readingId: x.readingId, value: 125, source: "office", reason: "Misread" });
    await env.admin.billing.corrections.post({ id: randomUUID(), accountId: x.a.accountId, period: "2025-02", evidence: { note: "Photo of the dial" } });
    await settle();
    const after = await raised();
    expect(after.map((r) => String(r.raised_at))).toEqual(before.map((r) => String(r.raised_at)));
  });

  it("a void and re-bill of the invoice changes the units through the same consumer", async () => {
    const x = await dmaWithBill();
    await settle();
    await compute(x.dma);
    const rebilled = await env.admin.billing.documents.rebill({
      idempotencyKey: env.key("rebill"),
      documentId: x.invoiceId,
      reason: "Wrong dial",
      bill: env.billInput(x.a, { period: "2025-02", reading: { dial: 140 }, readings: [{ period: "2025-01", kind: "actual", dial: 115 }] }) as never,
    });
    expect(rebilled).toHaveProperty("replacement");
    await settle();
    expect(await latest(x.dma)).toMatchObject({ billedMeteredActual: "25.000", nrwVolume: "975.000" });
  });

  it("a manual credit note carries no service span and no units, so it queues nothing and changes no balance", async () => {
    const x = await dmaWithBill();
    await settle();
    await compute(x.dma);
    const before = await runs(x.dma);
    const queued = () => env.t.admin.execute<{ n: string }>(sql`select count(*)::text n from kernel.job where type = 'nrw.compute' and idempotency_key like 'nrw.recompute:%'`).then((r) => Number(r[0]!.n));
    const jobsBefore = await queued();
    // A manual credit note has adjustment lines with no service span and no units: nothing is queued and no run is added.
    const asked = await env.admin.billing.adjustments.request({ accountId: x.a.accountId, kind: "credit_note", amount: 5_000n, reasonCode: "GOODWILL", note: "Goodwill" });
    await env.accountant().approvals.approve({ id: asked.approvalId });
    await env.admin.billing.creditNotes.issue({ approvalId: asked.approvalId, accountId: x.a.accountId, invoiceTypeId: env.invoiceTypeId, relatedDocumentId: x.invoiceId, lines: [{ description: "Goodwill", amount: 5_000n }], note: "Goodwill" });
    await settle();
    expect(await queued()).toBe(jobsBefore);
    expect(await runs(x.dma)).toBe(before);
  });
});

describe("the schedule re-evaluates a window that already has a scheduled run", () => {
  it("a correction posted after the monthly run shows up on the next day's pass", async () => {
    const current = (await env.admin.config.list()).find((s) => s.key === "nrw.schedule");
    await env.admin.config.set({ key: "nrw.schedule", value: { mode: "monthly", dayOfMonth: 2, ownerUserId: null }, expectedVersion: current?.latestVersion ?? 0 });
    const x = await dmaWithBill();
    const stored = async () => Number((await env.t.admin.execute<{ n: string }>(sql`select count(*)::text n from nrw.balance_run where dma_id = ${x.dma} and trigger = 'schedule'`))[0]!.n);
    await scheduleNrw(env.t.app, new Date("2025-03-02T09:00:00Z"));
    await runJobs(env.t.app, jobs, { batch: 50 });
    expect(await stored()).toBe(1);
    expect((await latest(x.dma)).billedMeteredActual).toBe("15.000");

    // Correct it, and do NOT run the outbox: only the schedule can see it.
    await env.admin.metering.readings.correct({ readingId: x.readingId, value: 125, source: "office", reason: "Misread" });
    await env.admin.billing.corrections.post({ id: randomUUID(), accountId: x.a.accountId, period: "2025-02", evidence: { note: "Photo of the dial" } });
    await scheduleNrw(env.t.app, new Date("2025-03-03T09:00:00Z"));
    await runJobs(env.t.app, jobs, { batch: 50 });
    expect(await stored()).toBe(2);
    expect((await latest(x.dma)).billedMeteredActual).toBe("10.000");

    // The day after with nothing new adds nothing.
    await scheduleNrw(env.t.app, new Date("2025-03-04T09:00:00Z"));
    await runJobs(env.t.app, jobs, { batch: 50 });
    expect(await stored()).toBe(2);
  });
});
