// Water balance data (U-950 to U-955, R-01, R-02): the settings, an inlet bulk meter per DMA on its own supply
// point with month-end readings made from the planned history, communal standpipes without a meter (their use is
// assumed), an illegal-use case with assessed units dated into October, and the balances. A setting somebody
// has set, and a balance already computed, are left alone.
import { sql } from "drizzle-orm";
import { bulkSeries, DMA_SETUPS, NRW_WINDOWS, STANDPIPE } from "../nrw-plan";
import { routeCentre } from "../plan";
import { scenarioId } from "../scenarios-plan";
import type { Uat } from "./shared";

/** Inside October, so DMA-01's newest balance counts it (the second SQL write of the BWP seed). */
const CASE_DATE = "2026-10-15";
const CASE_UNITS = 40;

interface Zone {
  areaId: string;
  schemeId: string;
  zoneId: string;
  routeCode: string;
  location: { lat: number; lng: number };
}

async function zoneOf(uat: Uat, dmaCode: string): Promise<Zone> {
  const { ctx, source } = uat;
  const index = source.plan.routes.findIndex((r) => r.dmaCode === dmaCode);
  const route = source.plan.routes[index];
  const areas = await ctx.api.hierarchy.areas({ includeArchived: false });
  const id = (code: string) => {
    const area = areas.find((a) => a.code === code);
    if (!area) throw new Error(`BWP UAT data: no area ${code}`);
    return area.id;
  };
  if (!route) throw new Error(`BWP UAT data: no route has ${dmaCode}`);
  return { areaId: id(dmaCode), schemeId: id("BIB"), zoneId: id(route.zoneCode), routeCode: route.routeCode, location: routeCentre(index, source.plan.routes.length) };
}

/** The accounts the seed adds for the water balance, by customer name. */
async function seededAccounts(uat: Uat): Promise<Map<string, { id: string; number: string }>> {
  const found = new Map<string, { id: string; number: string }>();
  for (let after: string | undefined; ; ) {
    const page = await uat.ctx.api.accounts.list({ limit: 200, ...(after ? { after } : {}) });
    for (const a of page) if (a.customerName.endsWith("(UAT)")) found.set(a.customerName, { id: a.id, number: a.number });
    if (page.length < 200) return found;
    after = page.at(-1)!.number;
  }
}

/** An organization's own account in a DMA, with one service point and no route (so no billing cycle expects it). */
async function ownAccount(uat: Uat, accounts: Map<string, { id: string; number: string }>, name: string, address: string, zone: Zone, offset: number, categoryId?: string) {
  const { ctx } = uat;
  let account = accounts.get(name);
  if (!account) {
    const clerk = await ctx.as("wairimu");
    const customer = await clerk.accounts.customers.create({ type: "organization", name });
    const made = await clerk.accounts.create({ customerId: customer.id, ...(categoryId ? { categoryId } : {}) });
    account = { id: made.id, number: made.number };
    accounts.set(name, account);
  }
  const existing = (await ctx.api.accounts.get({ id: account.id })).servicePoints[0];
  const point =
    existing ??
    (await (await ctx.as("wairimu")).accounts.servicePoints.create({
      accountId: account.id,
      address,
      location: { lat: Number((zone.location.lat + offset).toFixed(6)), lng: Number((zone.location.lng + offset).toFixed(6)) },
      schemeId: zone.schemeId,
      zoneId: zone.zoneId,
      dmaId: zone.areaId,
      connectionStatus: "CONNECTED",
    }));
  return { ...account, servicePointId: point.id };
}

/** Active, connected, unmetered accounts whose use is assumed by category. Returns them for the map. */
export async function seedStandpipes(uat: Uat): Promise<{ number: string; routeCode: string; dmaCode: string }[]> {
  const { ctx } = uat;
  const { api } = ctx;
  const accounts = await seededAccounts(uat);
  const category = (await api.tariffs.categories.list({ includeInactive: false })).find((c) => c.code === STANDPIPE.category);
  if (!category) throw new Error(`BWP UAT data: no ${STANDPIPE.category} category`);
  const made: { number: string; routeCode: string; dmaCode: string }[] = [];
  let next = 1;
  for (const setup of DMA_SETUPS) {
    for (let i = 0; i < setup.standpipes; i += 1, next += 1) {
      const zone = await zoneOf(uat, setup.code);
      const account = await ownAccount(uat, accounts, `Communal standpipe ${next} (UAT)`, `Communal standpipe ${next}, ${setup.code}`, zone, 0.0005 * (i + 1), category.id);
      let status = await api.accounts.activation.status({ accountId: account.id });
      const state = (await api.accounts.get({ id: account.id })).commercialStatus;
      if (state === "NEW" || state === "PENDING_PAYMENT") {
        if (status.needsPendingPaymentFirst) await api.accounts.markPendingPayment({ accountId: account.id, reason: "Communal standpipe: no connection charge" });
        status = await api.accounts.activation.status({ accountId: account.id });
        for (const gate of status.gates) {
          if (gate.state === "unmet" && gate.via === "checklist") await api.accounts.activation.tick({ accountId: account.id, gateKey: gate.key, note: "Communal standpipe" });
        }
        // No meter and no deposit by design: the owner overrides the gates, recorded as such.
        const unmet = (await api.accounts.activation.status({ accountId: account.id })).gates.some((g) => g.state === "unmet");
        await api.accounts.activate({ accountId: account.id, reason: "Communal standpipe without a meter", ...(unmet ? { override: true } : {}) });
      }
      made.push({ number: account.number, routeCode: zone.routeCode, dmaCode: setup.code });
    }
  }
  return made;
}

async function settings(uat: Uat, lastDmaArea: string): Promise<void> {
  const { ctx } = uat;
  const { api } = ctx;
  const current = await api.config.list();
  const once = async (key: string, value: unknown, reason: string) => {
    const setting = current.find((s) => s.key === key);
    if (!setting) throw new Error(`BWP UAT data: no setting ${key}`);
    if (setting.latestVersion) return;
    await api.config.set({ key, value, expectedVersion: 0, reason } as Parameters<typeof api.config.set>[0]);
  };
  const owner = ctx.userIds.get("mumbi")!;
  // From the 28th: a worker re-evaluates October (no change) and leaves November alone until 28 December.
  await once("nrw.schedule", { mode: "monthly", dayOfMonth: 28, ownerUserId: owner }, "UAT: monthly balances, exceptions to the owner");
  await once("nrw.assumedConsumption", { unitsPerMonth: { [STANDPIPE.category]: STANDPIPE.unitsPerMonth } }, "UAT: assumed use of unmetered standpipes");
  await once("nrw.lossAssumptions", { meterUnderRegistrationPercent: 2, dataHandlingErrorPercent: 1 }, "UAT: apparent loss assumptions");
  await once("metering.bulk_schedules", { schedules: [{ dmaId: lastDmaArea, everyDays: 30, startDate: "2026-07-31" }] }, "UAT: the DMA-03 inlet is read monthly");
}

async function bulkMeters(uat: Uat): Promise<void> {
  const { ctx, source, history } = uat;
  const { api } = ctx;
  const accounts = await seededAccounts(uat);
  for (const setup of DMA_SETUPS) {
    const meterId = scenarioId(`bulk:${setup.code}`);
    const series = bulkSeries(source.plan, history, setup);
    if (!(await api.metering.installations.list({ meterId })).length) {
      const zone = await zoneOf(uat, setup.code);
      const point = await ownAccount(uat, accounts, `${setup.code} inlet station (UAT)`, `${setup.code} inlet chamber`, zone, -0.0005);
      const supervisor = await ctx.as("kimani");
      await supervisor.metering.meters.register({ id: meterId, serial: `BWP-BULK-${setup.code}`, model: "DN100 bulk", dialDigits: 8, kind: "bulk", dmaId: zone.areaId, direction: "inlet" });
      await supervisor.metering.installations.install({ id: scenarioId(`bulk-install:${setup.code}`), meterId, servicePointId: point.servicePointId, installedAt: new Date(`${series.installedOn}T08:00:00+03:00`), initialReading: { value: series.initial } });
    }
    const have = new Set((await api.metering.readings.list({ meterId, limit: 50 })).map((r) => r.id));
    for (const reading of series.readings) {
      const id = scenarioId(`bulk-reading:${setup.code}:${reading.date}`);
      if (have.has(id)) continue;
      const recorded = await (await ctx.as("mwaura")).metering.readings.record({ id, meterId, value: reading.value, readAt: new Date(`${reading.date}T11:00:00+03:00`), source: "technician" });
      if (!recorded.reading.cleared) throw new Error(`BWP UAT data: the ${setup.code} inlet reading of ${reading.date} was held for review (${recorded.reading.flags.join(", ")})`);
    }
  }
}

/**
 * Billing asks for a correction when a reading lands in a closed period, an inlet meter's included, though nothing
 * is billed to its supply point: those are closed with that note, so no tester posts one.
 */
async function dismissInletCorrections(uat: Uat): Promise<void> {
  const { ctx } = uat;
  const inlets = [...(await seededAccounts(uat))].filter(([name]) => name.endsWith("inlet station (UAT)")).map(([, a]) => `correction:${a.id}:`);
  const open = await ctx.api.exceptions.list({ view: "active", type: "CORRECTION_NEEDED", limit: 500 });
  for (const item of open.filter((e) => inlets.some((prefix) => e.dedupeKey?.startsWith(prefix)))) {
    await (await ctx.as("muthoni")).exceptions.resolve({ id: item.id, note: "Reading of a DMA inlet meter: nothing is billed on this supply point" });
  }
}

async function revenueCase(uat: Uat): Promise<string> {
  const { ctx, picks } = uat;
  const account = await uat.account(picks.nrw.revenueCase);
  const caseId = scenarioId("nrw-revenue-case");
  if (!(await ctx.api.billing.cases.list({ accountId: account.id })).length) {
    await (await ctx.as("muthoni")).billing.cases.open({
      id: caseId,
      kind: "illegal_consumption",
      accountId: account.id,
      servicePointId: account.servicePointId,
      title: "Bypass found on a closed connection",
      detail: "A pipe round the closed valve feeds a tank.",
      data: { assessedUnits: CASE_UNITS },
    });
  }
  // A case opened today is outside the billed months: dated into October through the admin connection, as seed-nrw does.
  await ctx.admin!.execute(sql`update billing.revenue_case set created_at = ${`${CASE_DATE}T08:00:00Z`}::timestamptz
    where organization_id = ${ctx.organizationId} and case_id = ${caseId} and created_at >= '2026-11-01'`);
  return account.number;
}

export async function seedNrw(uat: Uat): Promise<void> {
  const { ctx, sheet } = uat;
  const { api } = ctx;
  const areas = new Map<string, string>();
  for (const setup of DMA_SETUPS) areas.set(setup.code, (await zoneOf(uat, setup.code)).areaId);
  await settings(uat, areas.get(DMA_SETUPS.at(-1)!.code)!);
  await bulkMeters(uat);
  const caseAccount = await revenueCase(uat);
  await ctx.drain();
  await dismissInletCorrections(uat);

  for (const setup of DMA_SETUPS) {
    const dmaId = areas.get(setup.code)!;
    for (const { month, expected } of setup.balances) {
      const window = NRW_WINDOWS[month];
      const done = await api.nrw.balance.history({ dmaId, limit: 24 });
      if (done.some((b) => b.windowFrom === window.from && b.windowTo === window.to)) continue;
      const [balance] = (await (await ctx.as("gathoni")).nrw.balance.compute({ dmaId, ...window })).balances;
      if (balance?.status !== expected) {
        throw new Error(`BWP UAT data: the ${month} balance of ${setup.code} is ${balance?.status ?? "missing"}, expected ${expected} (flags ${balance?.flags.join(", ") ?? "none"}, coverage ${balance?.coverageShare ?? "none"})`);
      }
    }
  }
  await ctx.drain();

  const lines: string[] = [];
  for (const b of await api.nrw.balance.list({})) {
    lines.push(`${b.dmaName} ${b.windowFrom.slice(0, 7)} ${b.status}${b.nrwPercent ? ` (${Number(b.nrwPercent).toFixed(1)}%)` : ""}`);
  }
  sheet.add("U-950", "gathoni", `NRW list, newest per DMA: ${lines.join("; ")}. Earlier months are computed too`);
  sheet.add("U-951", "gathoni", `DMA-01 (BWP's "DMA-KW1"), October: inlet, billed actual and estimated, two standpipes assumed, ${CASE_UNITS} unauthorised units from the case on account ${caseAccount}`);
  sheet.add("U-952", "gathoni", "DMA-02, 1 to 17 November: low coverage, because November is not billed");
  sheet.add("U-953", "gathoni", "DMA-03, October: incomplete, the inlet was last read on 31 August");
  sheet.add("U-954", "gathoni to look; mumbi@bwp.test owns it", "Exception: the bulk reading of BWP-BULK-DMA-03 is overdue");
  sheet.add("U-955", "mumbi@bwp.test", "Settings, NRW: change the kiosk units a month, then on NRW recompute DMA-01 for 2026-10-01 to 2026-10-31. From 28 December a running worker computes November, for which no inlet is read to the end: every DMA then lists as incomplete");
}
