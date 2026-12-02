// Dev data for non-revenue water (Phase 11, R-01, R-02), for MAJISAFI. Written through the real API as the owner. It needs
// Metering (NRW requires it); Accounts is always licensed with it, Billing and Tariffs make the balance computable. Contents:
//  - bulk reading jobs (M-12, W-01, W-02): DMA-KW1 has a daily repeating reading task assigned to the technician (only if
//    Metering lists them as someone who can be given the DMA's jobs; roles and scopes are never changed), and the worker's
//    sweep runs at the end, so each KW1 bulk meter has a job as soon as the seed is done. DMA-G1 has no task;
//  - settings: `nrw.assumedConsumption` (the `kiosk` category, 120 units a month), `nrw.coverage` (0.6, assumed above 0.5 of the volume is too much), `nrw.lossAssumptions`
//    (meter under-registration 2%, data handling 1%) and `nrw.schedule` (monthly, day 2, the owner is the exception owner);
//  - DMA-KW1 (Kahawa West): an inlet and an outlet bulk meter (the outlet feeds DMA-G1), each on its own supply-point account,
//    with actual readings on the last day of each of the last three months, so the last two calendar months are computable;
//  - DMA-G1 (Githurai 1): an inlet bulk meter last read before the window, and a reading schedule, so its balance is
//    `incomplete` and NRW_BULK_READING_MISSING stays open (the honest state);
//  - bills for last month on accounts in DMA-KW1: actual (James Mutua, on top of the nine Collections bills), estimated (Ruth
//    Moraa); Daniel Kiplagat's kiosk is flat rate and unmetered, so its consumption is the category assumption;
//  - an illegal-consumption revenue case with 18 assessed units on Francis Maina (disconnected, so no bill counts it), dated into
//    last month through the admin connection (a case opened today is outside last month's window);
//  - balances: DMA-KW1 for last month (`ok`, coverage 75% = actual bills 67% plus the assumed kiosk, with the loss components), for the month before (no bills there, only the kiosk assumed: `low_coverage`, flagged `assumption_heavy`),
//    and DMA-G1 for last month (`incomplete`).
// Keys for "already there": fixed ids (`5eed1200-...`) for meters, readings and the case, the supply-point customers' names, and
// the balance's own inputs hash (the same inputs are the same run). A second run on the same day changes nothing.
import { createCaller, sweepBulkReadingJobs, work } from "@flowless/api";
import type { Database } from "@flowless/db";
import { addDays, todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";

type Api = ReturnType<typeof createCaller>;

export interface NrwSeedContext {
  api: Api;
  areas: Map<string, string>;
  routes: Map<string, string>;
  drain: () => Promise<unknown>;
  ownerUserId: string | null;
  /** The app connection, for the bulk reading job sweep. */
  db: Database;
  /** Who is given DMA-KW1's reading jobs. */
  technicianId: string | null;
  /** The owner-role connection, only to date the revenue case into last month; without it the case is skipped with a log line. */
  admin: Database | null;
}

export interface NrwSeedOutcome {
  meters: number;
  readings: number;
  bills: number;
  balances: number;
  openExceptions: number;
  /** Bulk reading jobs this run's sweep raised (in every organization, as the worker's pass does). */
  jobs: number;
  skipped: string | null;
}

const ID = (n: number) => `5eed1200-0000-4000-8000-${String(n).padStart(12, "0")}`;
const METER = { kwInlet: ID(1), kwOutlet: ID(2), g1Inlet: ID(3) };
const CASE_ID = ID(100);
const at = (date: string) => new Date(`${date}T08:00:00Z`);

/** First and last day of the month `back` months before the month of `today` (UTC, on the date string). */
function monthRange(today: string, back: number) {
  const first = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
  first.setUTCMonth(first.getUTCMonth() - back);
  const last = new Date(first);
  last.setUTCMonth(last.getUTCMonth() + 1);
  last.setUTCDate(0);
  return { from: first.toISOString().slice(0, 10), to: last.toISOString().slice(0, 10), period: first.toISOString().slice(0, 7) };
}

export async function seedNrwData(cx: NrwSeedContext): Promise<NrwSeedOutcome> {
  const { api } = cx;
  const outcome: NrwSeedOutcome = { meters: 0, readings: 0, bills: 0, balances: 0, openExceptions: 0, jobs: 0, skipped: null };
  const licensed = await api.entitlements.list();
  if (!licensed.includes("nrw")) return { ...outcome, skipped: "nrw is not licensed" };
  const kw1 = cx.areas.get("DMA-KW1");
  const g1 = cx.areas.get("DMA-G1");
  if (!kw1 || !g1) return { ...outcome, skipped: "DMA-KW1 or DMA-G1 is missing" };
  // A DMA (or a zone above it) someone archived while testing the hierarchy takes no new service points: bring both back, parents first.
  const all = await api.hierarchy.areas({ includeArchived: true });
  for (const start of [kw1, g1]) {
    const chain: typeof all = [];
    for (let a = all.find((x) => x.id === start); a; a = all.find((x) => x.id === a!.parentId)) chain.unshift(a);
    for (const a of chain) if (a.archivedAt) await api.hierarchy.restoreArea({ id: a.id });
  }
  const today = todayIn("Africa/Nairobi");
  const last = monthRange(today, 1);
  const before = monthRange(today, 2);
  const third = monthRange(today, 3);

  const setting = async (key: string, value: unknown) => {
    const current = (await api.config.list()).find((s) => s.key === key) as { latestVersion?: number; version?: number } | undefined;
    await api.config.set({ key, value, expectedVersion: current?.latestVersion ?? current?.version ?? 0 } as never);
  };

  /* ---------- settings ---------- */
  await setting("nrw.assumedConsumption", { unitsPerMonth: { kiosk: 120 } });
  await setting("nrw.coverage", { minimumShare: 0.6, assumptionHeavyShare: 0.5 });
  await setting("nrw.lossAssumptions", { meterUnderRegistrationPercent: 2, dataHandlingErrorPercent: 1 });
  await setting("nrw.schedule", { mode: "monthly", dayOfMonth: 2, ...(cx.ownerUserId ? { ownerUserId: cx.ownerUserId } : {}) });
  // One setting holds every DMA's schedule. An entry that is there is left as it is (a later run, or a tester who changed
  // it, keeps its dates and mode); only a missing one is added.
  const saved = (await api.config.list()).find((s) => s.key === "metering.bulk_schedules");
  const schedules = [...((saved?.value as { schedules?: { dmaId: string }[] } | undefined)?.schedules ?? [])];
  const missing = (dmaId: string) => !schedules.some((s) => s.dmaId === dmaId);
  if (missing(g1)) schedules.push({ dmaId: g1, everyDays: 30, startDate: third.from } as never);
  if (missing(kw1) && licensed.includes("work-orders")) {
    const { userIds } = await api.metering.bulk.assignees({ dmaId: kw1 });
    // Daily from the first seed: due the day it is saved whatever the date, so there is a job to try at once.
    if (cx.technicianId && userIds.includes(cx.technicianId)) {
      schedules.push({ dmaId: kw1, everyDays: 1, startDate: today, mode: "repeating", assigneeUserId: cx.technicianId } as never);
    } else console.log("NRW seed: no bulk reading jobs for DMA-KW1 (the technician cannot be given its jobs)");
  }
  await setting("metering.bulk_schedules", { schedules });

  /* ---------- bulk meters on their own supply points ---------- */
  const accountsByName = new Map((await api.accounts.list({ limit: 200 })).map((a) => [a.customerName, a]));
  const supplyPoint = async (name: string, address: string, dmaId: string) => {
    let account = accountsByName.get(name);
    if (!account) {
      const customer = await api.accounts.customers.create({ type: "organization", name });
      const created = await api.accounts.create({ customerId: customer.id });
      account = (await api.accounts.list({ limit: 200 })).find((a) => a.id === created.id)!;
      accountsByName.set(name, account);
    }
    const existing = (await api.accounts.servicePoints.list({ accountId: account.id }))[0];
    if (existing) return existing.id;
    return (await api.accounts.servicePoints.create({ accountId: account.id, address, schemeId: cx.areas.get("RUI")!, dmaId })).id;
  };
  const installed = new Set((await api.metering.installations.list({ limit: 200 })).map((i) => i.meterId));
  // Each meter: last day of the month three, two and one months back; the base is 10,000 and the monthly volume follows.
  const bulk = async (id: string, serial: string, direction: "inlet" | "outlet", dmaId: string, point: string, base: number, volumes: number[]) => {
    const dates = [third.to, before.to, last.to].slice(0, volumes.length + 1);
    if (!installed.has(id)) {
      await api.metering.meters.register({ id, serial, model: "Dev seed bulk meter", dialDigits: 8, kind: "bulk", dmaId, direction } as never);
      await api.metering.installations.install({ meterId: id, servicePointId: point, installedAt: at(addDays(dates[0]!, -2)), initialReading: { value: base - 20 } });
      outcome.meters += 1;
    }
    // A reading that is there stays as first written: in a later month the dates here have moved on, and the same id
    // with another date would be refused.
    const have = new Set((await api.metering.readings.list({ meterId: id, limit: 200 })).map((r) => r.id));
    let dial = base;
    for (const [i, date] of dates.entries()) {
      if (i > 0) dial += volumes[i - 1]!;
      const readingId = ID(Number(id.slice(-4)) * 10 + i);
      if (have.has(readingId)) continue;
      const recorded = await api.metering.readings.record({ id: readingId, meterId: id, value: dial, readAt: at(date), source: "technician", note: "Dev seed: bulk meter reading" });
      if (!recorded.replayed) outcome.readings += 1;
    }
  };
  const inletPoint = await supplyPoint("Kahawa West DMA inlet station", "Inlet chamber, Kahawa West Phase 2", kw1);
  const outletPoint = await supplyPoint("Kahawa West DMA outlet to Githurai", "Outlet valve chamber, Kahawa West Phase 2", kw1);
  const githuraiPoint = await supplyPoint("Githurai DMA inlet station", "Inlet chamber, Githurai 45", g1);
  await bulk(METER.kwInlet, "BULK-KW1-IN", "inlet", kw1, inletPoint, 10_000, [780, 800]);
  await bulk(METER.kwOutlet, "BULK-KW1-OUT", "outlet", kw1, outletPoint, 2_000, [55, 60]);
  // Githurai's inlet was last read three months back and nothing since: the schedule is overdue and its window cannot be measured.
  await bulk(METER.g1Inlet, "BULK-G1-IN", "inlet", g1, githuraiPoint, 5_000, []);

  /* ---------- bills for last month on accounts in DMA-KW1 ---------- */
  const usage = (await api.tariffs.invoiceTypes.list()).find((t) => t.code === "usage");
  const bill = async (name: string, how: { dial: number } | { units: number }, baseline: number) => {
    const account = accountsByName.get(name);
    if (!account || !usage) return;
    const detail = (await api.accounts.get({ id: account.id })) as { categoryId?: string | null };
    if (!detail.categoryId) return;
    const issued: unknown = await api.billing.invoices
      .issueUsage({
        idempotencyKey: `seed-nrw-bill-${name}`,
        accountId: account.id,
        categoryId: detail.categoryId,
        invoiceTypeId: usage.id,
        period: last.period,
        reading: how,
        readings: [{ period: before.period, kind: "actual", dial: baseline }],
      } as never)
      .catch((error: unknown) => ({ outcome: "error", message: error instanceof Error ? error.message : String(error) }));
    if ((issued as { outcome?: string }).outcome === "issued" && !(issued as { replayed?: boolean }).replayed) outcome.bills += 1;
    else if ((issued as { outcome?: string }).outcome === "error") console.log("NRW seed: no bill for %s (%s)", name, (issued as { message: string }).message.slice(0, 200));
  };
  if (licensed.includes("billing") && licensed.includes("tariffs")) {
    await bill("James Mutua", { dial: 135 }, 100); // 35 actual units
    await bill("Ruth Moraa", { units: 25 }, 100); // 25 estimated units
  }
  await cx.drain();

  /* ---------- an illegal-consumption case with assessed units ---------- */
  const francis = accountsByName.get("Francis Maina");
  if (francis && licensed.includes("billing")) {
    if (!cx.admin) console.log("NRW seed: the revenue case is skipped (DATABASE_ADMIN_URL is not set, needed to date it into last month)");
    else {
      const point = (await api.accounts.servicePoints.list({ accountId: francis.id }))[0];
      await api.billing.cases.open({
        id: CASE_ID,
        kind: "illegal_consumption",
        accountId: francis.id,
        ...(point ? { servicePointId: point.id } : {}),
        title: "Dev seed: bypass found on a disconnected service",
        detail: "Inspection found a bypass round the closed valve.",
        data: { assessedUnits: 18 },
      });
      await cx.admin.execute(sql`update billing.revenue_case set created_at = ${`${addDays(last.to, -5)}T08:00:00Z`}::timestamptz where case_id = ${CASE_ID}`);
    }
  }

  /* ---------- balances ---------- */
  const compute = async (dmaId: string, window: { from: string; to: string }) => {
    const done = await api.nrw.balance.compute({ dmaId, ...window });
    outcome.balances += done.balances.filter((b) => !b.replayed).length;
  };
  await compute(kw1, before); // no bills that month: low coverage, shown as it is
  await compute(kw1, last);
  await compute(g1, last);
  await cx.drain();
  // The worker would do this within a minute; here the jobs exist as soon as the seed ends. It covers every organization,
  // and raises nothing while a meter's job is open.
  outcome.jobs = await sweepBulkReadingJobs(cx.db, work);
  await cx.drain();
  outcome.openExceptions = (await api.exceptions.list({ view: "active" })).filter((e) => e.type.startsWith("NRW_")).length;
  return outcome;
}
