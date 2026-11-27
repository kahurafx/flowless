import { balanceRun, lossComponent } from "@flowless/db/schema/nrw";
import { NRW_BALANCE_STATUSES, nrwMissingInputs, scopeCovers, type Scope } from "@flowless/shared-types";
import type { Transaction } from "@flowless/db";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { areasById } from "../../kernel/areas";
import type { BalanceRunRow } from "./balance";

/*
 * Reads of stored balances (R-01) for the router. A limited member (K-03) sees the DMAs their area scope covers: a DMA is an
 * area, so the scope's area ids (already expanded to everything below) decide; a route-only scope covers no DMA.
 */

export const covers = (scope: Scope, dmaId: string) => scopeCovers(scope, { areaId: dmaId });

const isoDate = z.iso.date();

export const listInput = z
  .object({
    /** Only balances of exactly this window. */
    from: isoDate.optional(),
    to: isoDate.optional(),
    status: z.enum(NRW_BALANCE_STATUSES).optional(),
    dmaId: z.uuid().optional(),
  })
  .default({});

export const historyInput = z.object({ dmaId: z.uuid(), limit: z.number().int().min(1).max(120).default(24) });

export const computeInput = z.object({ dmaId: z.uuid().optional(), from: isoDate.optional(), to: isoDate.optional() }).default({});

export interface PresentedBalance {
  id: string;
  dmaId: string;
  dmaName: string;
  windowFrom: string;
  windowTo: string;
  computedAt: Date;
  trigger: string;
  status: BalanceRunRow["status"];
  /** The seven volumes are null when their input is missing (`nrwMissingInputs`), also on runs that stored 0 there (engine 1 to 3). */
  systemInputInlet: string | null;
  systemInputOutlet: string | null;
  netInput: string | null;
  billedMeteredActual: string | null;
  billedEstimated: string | null;
  billedAssumed: string | null;
  billedAuthorisedTotal: string | null;
  nrwVolume: string | null;
  nrwPercent: string | null;
  /** Accounts with an actual bill spanning the window or an assumed figure over all accounts (engine 3 on); on a run of engine 1 or 2, the actual-only share. See `coverageCountsAssumed`. */
  coverageShare: string | null;
  /** The share with an ACTUAL bill spanning the window: stored from engine 3, the old coverage share before it. */
  actualShare: string | null;
  engineVersion: number;
  /** True from engine 3: the coverage counts assumed accounts too (an older run's coverage was the actual-only share). */
  coverageCountsAssumed: boolean;
  accountsTotal: number;
  accountsWithActualSpan: number;
  accountsAssumed: number;
  flags: string[];
}

/** The first engine version whose coverage counts assumed accounts as covered (and writes `actual_share` and the `assumption_heavy` flag). */
export const COVERAGE_ASSUMED_ENGINE = 3;

const flagsOf = (row: BalanceRunRow): string[] => (Array.isArray(row.flags) ? (row.flags as string[]) : []);

export function present(row: BalanceRunRow, dmaName: string): PresentedBalance {
  const flags = flagsOf(row);
  const missing = nrwMissingInputs(flags);
  const unless = (gone: boolean, v: string | null) => (gone ? null : v);
  const noBilling = flags.includes("billing_unlicensed");
  return {
    id: row.id,
    dmaId: row.dmaId,
    dmaName,
    windowFrom: row.windowFrom,
    windowTo: row.windowTo,
    computedAt: row.computedAt,
    trigger: row.trigger,
    status: row.status,
    systemInputInlet: unless(missing.systemInput, row.systemInputInlet),
    systemInputOutlet: unless(missing.systemInput, row.systemInputOutlet),
    netInput: unless(missing.systemInput, row.netInput),
    billedMeteredActual: unless(missing.billed, row.billedMeteredActual),
    billedEstimated: unless(missing.billed, row.billedEstimated),
    billedAssumed: unless(missing.assumed, row.billedAssumed),
    billedAuthorisedTotal: unless(missing.billed, row.billedAuthorisedTotal),
    nrwVolume: row.nrwVolume,
    nrwPercent: row.nrwPercent,
    coverageShare: unless(noBilling, row.coverageShare),
    actualShare: unless(noBilling, row.actualShare ?? (row.engineVersion < COVERAGE_ASSUMED_ENGINE ? row.coverageShare : null)),
    engineVersion: row.engineVersion,
    coverageCountsAssumed: row.engineVersion >= COVERAGE_ASSUMED_ENGINE,
    accountsTotal: row.accountsTotal,
    accountsWithActualSpan: row.accountsWithActualSpan,
    accountsAssumed: row.accountsAssumed,
    flags,
  };
}

/** The first engine version that writes loss components (R-02); an older run has none and says so. */
export const FIRST_LOSS_ENGINE = 2;

export interface PresentedComponent {
  code: string;
  category: string;
  /** Null exactly when `status` is `unavailable`: no data is never 0. Only the real-loss remainder can be negative. */
  volume: string | null;
  status: string;
  source: string;
  detail: unknown;
}

const COMPONENT_ORDER = ["unauthorised_consumption", "meter_inaccuracy", "data_handling", "unbilled_metered", "real_losses"];

/** The components that are a percentage of billed consumption: with none to count they are unavailable (loss engine 1 stored 0). */
const BILLED_PERCENT_COMPONENTS: readonly string[] = ["meter_inaccuracy", "data_handling"];

export async function componentsFor(tx: Transaction, runs: readonly BalanceRunRow[]): Promise<Map<string, PresentedComponent[]>> {
  const out = new Map<string, PresentedComponent[]>();
  if (runs.length === 0) return out;
  const noBase = new Set(runs.filter((r) => nrwMissingInputs(flagsOf(r)).billed).map((r) => r.id));
  const rows = await tx.select().from(lossComponent).where(inArray(lossComponent.balanceRunId, runs.map((r) => r.id)));
  for (const r of rows) {
    const list = out.get(r.balanceRunId) ?? [];
    const gone = r.volume !== null && noBase.has(r.balanceRunId) && BILLED_PERCENT_COMPONENTS.includes(r.code);
    list.push({ code: r.code, category: r.category, volume: gone ? null : r.volume, status: gone ? "unavailable" : r.status, source: gone ? "There is no billed consumption to take a percentage of" : r.source, detail: r.detail });
    out.set(r.balanceRunId, list);
  }
  for (const list of out.values()) list.sort((a, b) => COMPONENT_ORDER.indexOf(a.code) - COMPONENT_ORDER.indexOf(b.code));
  return out;
}

/** A `numeric(20,3)` string as BigInt thousandths, exactly. */
const milli = (v: string): bigint => {
  const neg = v.startsWith("-");
  const [whole = "0", frac = ""] = v.replace("-", "").split(".");
  const n = BigInt(whole) * 1000n + BigInt(frac.padEnd(3, "0").slice(0, 3));
  return neg ? -n : n;
};
const fromMilli = (m: bigint) => `${m < 0n ? "-" : ""}${(m < 0n ? -m : m) / 1000n}.${String((m < 0n ? -m : m) % 1000n).padStart(3, "0")}`;

/** Totals of the available apparent components and the real-loss remainder; null when the run has none of that. */
export function lossTotals(components: readonly PresentedComponent[] | undefined) {
  if (!components || components.length === 0) return { apparentVolume: null, realVolume: null, apparentUnavailable: [] as string[] };
  const apparent = components.filter((c) => c.category === "apparent");
  const available = apparent.filter((c) => c.volume !== null);
  const real = components.find((c) => c.category === "real");
  return {
    apparentVolume: available.length ? fromMilli(available.reduce((s, c) => s + milli(c.volume!), 0n)) : null,
    realVolume: real?.volume ?? null,
    apparentUnavailable: apparent.filter((c) => c.volume === null).map((c) => c.code),
  };
}

async function namesOf(tx: Transaction, rows: readonly BalanceRunRow[]) {
  const areas = await areasById(tx, rows.map((r) => r.dmaId));
  return (id: string) => areas.get(id)?.name ?? "DMA";
}

/** The latest balance of each DMA (newest window, then newest computation), optionally of one window or status. */
export async function latestBalances(tx: Transaction, scope: Scope, f: z.infer<typeof listInput>): Promise<PresentedBalance[]> {
  const limited = scope.kind === "limited" ? [...scope.areaIds] : null;
  if (limited && limited.length === 0) return [];
  const rows = await tx
    .selectDistinctOn([balanceRun.dmaId])
    .from(balanceRun)
    .where(and(f.from ? eq(balanceRun.windowFrom, f.from) : undefined, f.to ? eq(balanceRun.windowTo, f.to) : undefined, f.dmaId ? eq(balanceRun.dmaId, f.dmaId) : undefined, limited ? inArray(balanceRun.dmaId, limited) : undefined))
    .orderBy(asc(balanceRun.dmaId), desc(balanceRun.windowTo), desc(balanceRun.computedAt));
  const name = await namesOf(tx, rows);
  return rows.filter((r) => !f.status || r.status === f.status).map((r) => present(r, name(r.dmaId))).sort((a, b) => a.dmaName.localeCompare(b.dmaName));
}

/** A bulk meter that measured no day of the window has no volume: null, also where an older run stored 0. */
function presentInputs(inputs: unknown): unknown {
  const r = inputs as { bulkMeters?: unknown } | null;
  if (!r || !Array.isArray(r.bulkMeters)) return inputs;
  return { ...r, bulkMeters: (r.bulkMeters as { coveredDays?: unknown }[]).map((m) => (m.coveredDays === 0 ? { ...m, volume: null } : m)) };
}

/** One stored balance with the inputs it came from, or null (also when the viewer's scope does not cover its DMA). */
export async function balanceById(tx: Transaction, scope: Scope, id: string) {
  const [row] = await tx.select().from(balanceRun).where(eq(balanceRun.id, id));
  if (!row || !covers(scope, row.dmaId)) return null;
  const name = await namesOf(tx, [row]);
  const components = row.engineVersion >= FIRST_LOSS_ENGINE ? ((await componentsFor(tx, [row])).get(row.id) ?? []) : [];
  return {
    ...present(row, name(row.dmaId)),
    inputs: presentInputs(row.inputs),
    engineVersion: row.engineVersion,
    inputsHash: row.inputsHash,
    computedByUserId: row.computedByUserId,
    /** False for a run of an engine before the loss breakdown existed: recompute the window to get one. */
    componentsComputed: row.engineVersion >= FIRST_LOSS_ENGINE,
    components,
  };
}

/** The loss components of one stored balance (same scope rule as `balanceById`), or null. */
export async function componentsById(tx: Transaction, scope: Scope, id: string) {
  const [row] = await tx.select().from(balanceRun).where(eq(balanceRun.id, id));
  if (!row || !covers(scope, row.dmaId)) return null;
  const computed = row.engineVersion >= FIRST_LOSS_ENGINE;
  const components = computed ? ((await componentsFor(tx, [row])).get(row.id) ?? []) : [];
  return { runId: row.id, dmaId: row.dmaId, status: row.status, nrwVolume: row.nrwVolume, computed, components, ...lossTotals(components) };
}

/** A DMA's balances over time: one per window (the newest computation of it), newest window first. */
export async function balanceHistory(tx: Transaction, scope: Scope, f: z.infer<typeof historyInput>) {
  if (!covers(scope, f.dmaId)) return [];
  const rows = await tx
    .selectDistinctOn([balanceRun.windowTo, balanceRun.windowFrom])
    .from(balanceRun)
    .where(eq(balanceRun.dmaId, f.dmaId))
    .orderBy(desc(balanceRun.windowTo), desc(balanceRun.windowFrom), desc(balanceRun.computedAt))
    .limit(f.limit);
  const name = await namesOf(tx, rows);
  const comps = await componentsFor(tx, rows);
  return rows.map((r) => ({ ...present(r, name(r.dmaId)), ...lossTotals(comps.get(r.id)) }));
}
