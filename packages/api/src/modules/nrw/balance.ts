import { balanceRun, lossComponent } from "@flowless/db/schema/nrw";
import { scopeCovers, todayIn, type NrwTrigger, type Scope } from "@flowless/shared-types";
import { and, desc, eq, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { ActionEnv } from "../../kernel/action-env";
import { areasById } from "../../kernel/areas";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { regionalSetting } from "../../kernel/regional";
import { dmaMembership } from "../accounts";
import { billedUnitsByAccount, revenueCasesInWindow } from "../billing";
import { bulkInflow, dmasWithBulkMeters, installedMeters, supplyMeterPoints } from "../metering";
import { categoriesById, categoryIdsByCode } from "../tariffs";
import { jobsOfKinds } from "../work-orders";
import { computeBalance, ENGINE_VERSION, formatMilli, formatScaled4, type EngineAccount, type EngineBilled, type EngineBulkMeter, type EngineInput } from "./balance-engine";
import { balanceComputed } from "./events";
import { computeLosses, LOSS_ENGINE_VERSION, type LossInput } from "./loss-engine";
import { nrwAssumedConsumptionSetting, nrwCoverageSetting, nrwLossAssumptionsSetting, nrwWindowsSetting } from "./settings";

/*
 * Computing the water balance of DMAs (R-01). Gathers the three published reads, builds the pure engine's input, and appends a
 * `nrw.balance_run` snapshot per DMA and window. Idempotent: the same DMA, window and inputs (a hash over everything the engine
 * saw) is the same run, so recomputing changes nothing and publishes nothing; changed inputs append another run.
 * NRW reads no other module's tables: DMA names and levels come from the kernel's areas, Metering, Accounts, Billing and Tariffs
 * through their `index.ts`. A module that is not licensed contributes nothing and the balance says so in its flags (NF-31).
 */

export type BalanceRunRow = typeof balanceRun.$inferSelect;

const DAY = 86_400_000;
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/** The window a balance covers when none is named: the last `defaultDays` days ending yesterday, else the calendar month before `today`. */
export function defaultWindow(today: string, defaultDays: number | null): { from: string; to: string } {
  if (defaultDays) {
    const to = addDays(today, -1);
    return { from: addDays(to, -(defaultDays - 1)), to };
  }
  const firstOfThisMonth = `${today.slice(0, 7)}-01`;
  const to = addDays(firstOfThisMonth, -1);
  return { from: `${to.slice(0, 7)}-01`, to };
}

export interface ComputeRequest {
  /** Exactly these DMAs; omitted: every DMA with accounts or bulk meters (within `scope`). */
  dmaIds?: readonly string[];
  from?: string;
  to?: string;
  trigger: NrwTrigger;
  /** The viewer's scope (K-03): a limited one computes only the DMAs it covers. */
  scope?: Scope;
  /** Today in the organization's zone, when the caller already knows it (the job's own day). */
  today?: string;
}

export interface ComputedBalance {
  run: BalanceRunRow;
  replayed: boolean;
}

export async function computeBalances(env: ActionEnv, req: ComputeRequest): Promise<{ window: { from: string; to: string }; balances: ComputedBalance[] }> {
  const { tx, organizationId } = env;
  const timeZone = (await readSetting(tx, regionalSetting)).value.timeZone;
  const today = req.today ?? todayIn(timeZone);
  const windows = (await readSetting(tx, nrwWindowsSetting)).value;
  const window = req.from && req.to ? { from: req.from, to: req.to } : defaultWindow(today, windows.defaultDays);
  const assumed = (await readSetting(tx, nrwAssumedConsumptionSetting)).value;
  const coverage = (await readSetting(tx, nrwCoverageSetting)).value;
  const lossAssumptions = (await readSetting(tx, nrwLossAssumptionsSetting)).value;
  const licensed = new Set(await loadEntitlements(tx));
  const billingLicensed = licensed.has("billing");
  const tariffsLicensed = licensed.has("tariffs");
  // `leak` is a GIS kind, `illegal_connection` a Work Orders one: each is counted only while the module that can raise it is licensed (else null, never 0).
  const workOrdersLicensed = licensed.has("work-orders");
  const gisLicensed = licensed.has("gis");

  // The DMAs, and the accounts in them.
  const membership = await dmaMembership(tx);
  const bulk = await dmasWithBulkMeters(tx);
  const known = [...new Set([...membership.map((m) => m.dmaId), ...bulk.map((b) => b.dmaId)])].sort();
  let wanted = req.dmaIds ? [...new Set(req.dmaIds)] : known;
  const viewerScope = req.scope;
  if (viewerScope) wanted = wanted.filter((id) => scopeCovers(viewerScope, { areaId: id }));
  if (wanted.length === 0) return { window, balances: [] };

  // A bulk or master meter's service point is a measuring point at the DMA, not a customer connection.
  const supply = await supplyMeterPoints(tx, membership.map((m) => m.servicePointId));
  const customerPoints = membership.filter((m) => !supply.has(m.servicePointId));
  const meteredPoints = new Set((await installedMeters(tx, customerPoints.map((m) => m.servicePointId))).map((i) => i.servicePointId));
  const pointsTotal = new Map<string, number>();
  for (const m of customerPoints) pointsTotal.set(m.accountId, (pointsTotal.get(m.accountId) ?? 0) + 1);

  const wantedSet = new Set(wanted);
  const inWanted = customerPoints.filter((m) => wantedSet.has(m.dmaId) && m.billsConsumption);
  const accountIds = [...new Set(inWanted.map((m) => m.accountId))];
  const billedBy = new Map<string, EngineBilled>();
  if (billingLicensed && accountIds.length) {
    for (const b of await billedUnitsByAccount(tx, { from: window.from, to: window.to, accountIds })) {
      billedBy.set(b.accountId, { actualUnits: b.actualUnits, estimatedUnits: b.estimatedUnits, actualSpansWindow: b.actualSpansWindow, actualDays: b.actualDays, estimatedDays: b.estimatedDays });
    }
  }

  // Category ids to codes (Tariffs), and the assumed-consumption codes Tariffs does not know.
  const codeOfCategory = new Map<string, string>();
  if (tariffsLicensed) {
    const ids = [...new Set(inWanted.flatMap((m) => (m.categoryId ? [m.categoryId] : [])))];
    for (const [id, c] of await categoriesById(tx, organizationId, ids)) codeOfCategory.set(id, c.code.trim().toLowerCase());
  }
  const assumedPerMonth: Record<string, number> = {};
  for (const [code, units] of Object.entries(assumed.unitsPerMonth)) assumedPerMonth[code.trim().toLowerCase()] = units;
  const codes = Object.keys(assumedPerMonth);
  const knownCodes = tariffsLicensed ? new Set((await categoryIdsByCode(tx, organizationId, codes)).keys()) : new Set<string>();
  const unknownAssumedCodes = codes.filter((c) => !knownCodes.has(c)).sort();

  // Revenue-protection cases (R-02): every account placed in a wanted DMA, whether or not it bills consumption now (a terminated
  // account that kept consuming is exactly such a case).
  const dmasOfAccount = new Map<string, Set<string>>();
  for (const m of membership) dmasOfAccount.set(m.accountId, (dmasOfAccount.get(m.accountId) ?? new Set()).add(m.dmaId));
  const caseAccountIds = [...new Set(membership.filter((m) => wantedSet.has(m.dmaId)).map((m) => m.accountId))];
  const allCases = billingLicensed ? await revenueCasesInWindow(tx, { from: window.from, to: window.to, timeZone, accountIds: caseAccountIds }) : null;

  const names = await areasById(tx, wanted);
  const balances: ComputedBalance[] = [];
  for (const dmaId of wanted) {
    const area = names.get(dmaId);
    if (!area || area.level !== "dma") continue; // only a kernel DMA has a balance
    const flow = await bulkInflow(tx, { dmaId, from: window.from, to: window.to });
    const bulkMeters: EngineBulkMeter[] = flow.meters.map((m) => ({ meterId: m.meterId, direction: m.direction, volume: m.volume, coveredDays: m.coveredDays, servicePointId: m.servicePointId, installed: m.installed, flags: m.flags }));

    const mine = inWanted.filter((m) => m.dmaId === dmaId);
    const byAccount = new Map<string, typeof mine>();
    for (const m of mine) byAccount.set(m.accountId, [...(byAccount.get(m.accountId) ?? []), m]);
    const accounts: EngineAccount[] = [...byAccount.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([accountId, points]) => ({
        accountId,
        categoryCode: points[0]!.categoryId ? (codeOfCategory.get(points[0]!.categoryId) ?? null) : null,
        metered: points.some((p) => meteredPoints.has(p.servicePointId)),
        pointsInDma: points.length,
        pointsTotal: pointsTotal.get(accountId) ?? points.length,
        billed: billedBy.get(accountId) ?? null,
      }));

    // Loss components (R-02): the same window, the same DMA.
    const dmaPoints = membership.filter((m) => m.dmaId === dmaId);
    const pointIds = new Set(dmaPoints.map((m) => m.servicePointId));
    const dmaAccounts = new Set(dmaPoints.map((m) => m.accountId));
    let ambiguousCases = 0;
    const dmaCases =
      allCases === null
        ? null
        : allCases
            .filter((c) => {
              if (c.servicePointId) return pointIds.has(c.servicePointId);
              if (!dmaAccounts.has(c.accountId)) return false;
              if ((dmasOfAccount.get(c.accountId)?.size ?? 1) > 1) {
                ambiguousCases += 1; // no service point on the case and the account spans DMAs: attributing it would double count
                return false;
              }
              return true;
            })
            .map((c) => ({ caseId: c.caseId, assessedUnits: c.assessedUnits }));
    let leakJobs: number | null = null;
    let inspectionFindings: number | null = null;
    if (gisLicensed) leakJobs = (await jobsOfKinds(tx, { kinds: ["leak"], from: window.from, to: window.to, timeZone, placedOn: [dmaId] })).length;
    if (workOrdersLicensed) {
      const points = [...pointIds].sort();
      inspectionFindings = points.length
        ? (await jobsOfKinds(tx, { kinds: ["illegal_connection"], from: window.from, to: window.to, timeZone, assetIds: points, completedOnly: true })).filter((j) => j.finding !== null && j.finding !== "none").length
        : 0;
    }

    const input: EngineInput = { window, bulkMeters, billingLicensed, accounts, assumedPerMonth, unknownAssumedCodes, minimumShare: coverage.minimumShare, assumptionHeavyShare: coverage.assumptionHeavyShare };
    const figures = computeBalance(input);
    const lossInput: LossInput = {
      nrwVolume: figures.nrwVolume,
      billedMeteredActual: figures.billedMeteredActual,
      billedAuthorisedTotal: figures.billedAuthorisedTotal,
      billingLicensed,
      meterUnderRegistrationPercent: lossAssumptions.meterUnderRegistrationPercent,
      dataHandlingErrorPercent: lossAssumptions.dataHandlingErrorPercent,
      cases: dmaCases,
      inspectionFindings,
      leakJobs,
      meteredUnbilledAccounts: accounts.filter((a) => a.metered && !(a.billed && (a.billed.actualDays > 0 || a.billed.estimatedDays > 0))).length,
    };
    const losses = computeLosses(lossInput);
    const flags = losses.negativeReal ? [...figures.flags, "negative_real_loss" as const].sort() : figures.flags;
    const inputsHash = createHash("sha256").update(JSON.stringify({ engine: ENGINE_VERSION, lossEngine: LOSS_ENGINE_VERSION, input, lossInput })).digest("hex");
    const inputs = {
      engineVersion: ENGINE_VERSION,
      bulkMeters: flow.meters.map((m) => ({ meterId: m.meterId, serial: m.serial, direction: m.direction, installed: m.installed, volume: m.coveredDays > 0 ? m.volume : null, coveredDays: m.coveredDays, spanFrom: m.spanFrom, spanTo: m.spanTo, flags: m.flags })),
      minimumShare: coverage.minimumShare,
      assumptionHeavyShare: coverage.assumptionHeavyShare,
      billingLicensed,
      tariffsLicensed,
      assumedByCategory: figures.assumedByCategory,
      unknownAssumedCodes,
      accountsConsidered: accounts.length,
      lossAssumptions,
      ambiguousCases,
    };
    const milliText = (v: number | null) => (v === null ? null : formatMilli(v));
    const values = {
      organizationId,
      dmaId,
      windowFrom: window.from,
      windowTo: window.to,
      // clock_timestamp, not the transaction's now(): "newest" is the order the runs were written in, even across overlapping transactions.
      computedAt: sql`clock_timestamp()`,
      computedByUserId: env.actor.userId,
      trigger: req.trigger,
      inputsHash,
      engineVersion: ENGINE_VERSION,
      systemInputInlet: milliText(figures.systemInputInlet),
      systemInputOutlet: milliText(figures.systemInputOutlet),
      netInput: milliText(figures.netInput),
      billedMeteredActual: milliText(figures.billedMeteredActual),
      billedEstimated: milliText(figures.billedEstimated),
      billedAssumed: milliText(figures.billedAssumed),
      billedAuthorisedTotal: milliText(figures.billedAuthorisedTotal),
      nrwVolume: milliText(figures.nrwVolume),
      nrwPercent: figures.nrwPercentScaled === null ? null : formatScaled4(figures.nrwPercentScaled),
      coverageShare: figures.coverageScaled === null ? null : formatScaled4(figures.coverageScaled),
      actualShare: figures.actualShareScaled === null ? null : formatScaled4(figures.actualShareScaled),
      accountsTotal: figures.accountsTotal,
      accountsWithActualSpan: figures.accountsWithActualSpan,
      accountsAssumed: figures.accountsAssumed,
      status: figures.status,
      flags,
      inputs,
    };
    // Newest wins: a run is appended only when the inputs differ from the newest run of this DMA and window, so correcting a bill and
    // then undoing it reads as three runs (not as the first one again). The lock makes two computations of one window take turns.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`nrw.balance:${organizationId}:${dmaId}:${window.from}:${window.to}`}, 0))`);
    const [newest] = await tx
      .select()
      .from(balanceRun)
      .where(and(eq(balanceRun.dmaId, dmaId), eq(balanceRun.windowFrom, window.from), eq(balanceRun.windowTo, window.to)))
      .orderBy(desc(balanceRun.computedAt), desc(balanceRun.id))
      .limit(1);
    const [inserted] = newest && newest.inputsHash === inputsHash ? [] : await tx.insert(balanceRun).values(values).returning();
    if (inserted) {
      await tx.insert(lossComponent).values(
        losses.components.map((c) => ({ organizationId, balanceRunId: inserted.id, code: c.code, category: c.category, volume: c.volume === null ? null : formatMilli(c.volume), status: c.status, source: c.source, detail: c.detail })),
      );
      await env.audit({
        action: "nrw.balance_compute",
        subjectType: "balance_run",
        subjectId: inserted.id,
        after: { dmaId, window, status: inserted.status, netInput: inserted.netInput, nrwVolume: inserted.nrwVolume, nrwPercent: inserted.nrwPercent, trigger: req.trigger },
      });
      await env.publish(balanceComputed, {
        runId: inserted.id,
        dmaId,
        windowFrom: window.from,
        windowTo: window.to,
        status: inserted.status,
        trigger: req.trigger,
        netInput: inserted.netInput,
        billedAuthorisedTotal: inserted.billedAuthorisedTotal,
        nrwVolume: inserted.nrwVolume,
        nrwPercent: inserted.nrwPercent,
        coverageShare: inserted.coverageShare,
        actualShare: inserted.actualShare,
        flags,
      });
      balances.push({ run: inserted, replayed: false });
    } else {
      balances.push({ run: newest!, replayed: true });
    }
  }
  return { window, balances };
}
