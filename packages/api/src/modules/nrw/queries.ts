import { balanceRun } from "@flowless/db/schema/nrw";
import { NRW_BALANCE_STATUSES, scopeCovers, type Scope } from "@flowless/shared-types";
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
  systemInputInlet: string;
  systemInputOutlet: string;
  netInput: string;
  billedMeteredActual: string;
  billedEstimated: string;
  billedAssumed: string;
  billedAuthorisedTotal: string;
  nrwVolume: string | null;
  nrwPercent: string | null;
  coverageShare: string | null;
  accountsTotal: number;
  accountsWithActualSpan: number;
  accountsAssumed: number;
  flags: string[];
}

export function present(row: BalanceRunRow, dmaName: string): PresentedBalance {
  return {
    id: row.id,
    dmaId: row.dmaId,
    dmaName,
    windowFrom: row.windowFrom,
    windowTo: row.windowTo,
    computedAt: row.computedAt,
    trigger: row.trigger,
    status: row.status,
    systemInputInlet: row.systemInputInlet,
    systemInputOutlet: row.systemInputOutlet,
    netInput: row.netInput,
    billedMeteredActual: row.billedMeteredActual,
    billedEstimated: row.billedEstimated,
    billedAssumed: row.billedAssumed,
    billedAuthorisedTotal: row.billedAuthorisedTotal,
    nrwVolume: row.nrwVolume,
    nrwPercent: row.nrwPercent,
    coverageShare: row.coverageShare,
    accountsTotal: row.accountsTotal,
    accountsWithActualSpan: row.accountsWithActualSpan,
    accountsAssumed: row.accountsAssumed,
    flags: Array.isArray(row.flags) ? (row.flags as string[]) : [],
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

/** One stored balance with the inputs it came from, or null (also when the viewer's scope does not cover its DMA). */
export async function balanceById(tx: Transaction, scope: Scope, id: string) {
  const [row] = await tx.select().from(balanceRun).where(eq(balanceRun.id, id));
  if (!row || !covers(scope, row.dmaId)) return null;
  const name = await namesOf(tx, [row]);
  return { ...present(row, name(row.dmaId)), inputs: row.inputs as unknown, engineVersion: row.engineVersion, inputsHash: row.inputsHash, computedByUserId: row.computedByUserId };
}

/** A DMA's balances over time: one per window (the newest computation of it), newest window first. */
export async function balanceHistory(tx: Transaction, scope: Scope, f: z.infer<typeof historyInput>): Promise<PresentedBalance[]> {
  if (!covers(scope, f.dmaId)) return [];
  const rows = await tx
    .selectDistinctOn([balanceRun.windowTo, balanceRun.windowFrom])
    .from(balanceRun)
    .where(eq(balanceRun.dmaId, f.dmaId))
    .orderBy(desc(balanceRun.windowTo), desc(balanceRun.windowFrom), desc(balanceRun.computedAt))
    .limit(f.limit);
  const name = await namesOf(tx, rows);
  return rows.map((r) => present(r, name(r.dmaId)));
}
