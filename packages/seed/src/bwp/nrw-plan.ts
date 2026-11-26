/*
 * The BWP water balances (R-01, R-02): what each DMA's inlet meter reads, made from the planned history so the
 * volumes match what was billed. Pure, no I/O; `uat/nrw.ts` writes it through the API.
 */
import { unitsUsed, type HistoryMonth, type HistoryPlan } from "./history-plan";
import type { Plan } from "./plan";

export type NrwMonth = HistoryMonth | "2026-11";

/** The balance windows. A history bill covers its whole calendar month; November, unbilled, runs to the 17th. */
export const NRW_WINDOWS: Readonly<Record<NrwMonth, { from: string; to: string }>> = {
  "2026-08": { from: "2026-08-01", to: "2026-08-31" },
  "2026-09": { from: "2026-09-01", to: "2026-09-30" },
  "2026-10": { from: "2026-10-01", to: "2026-10-31" },
  "2026-11": { from: "2026-11-01", to: "2026-11-17" },
};
const BEFORE = "2026-07-31";
/** The category and monthly units assumed for a communal standpipe, which has no meter. */
export const STANDPIPE = { category: "kiosk", unitsPerMonth: 150 } as const;

export type BalanceStatus = "ok" | "low_coverage" | "incomplete";

export interface DmaSetup {
  code: string;
  /** Share of the water entering the zone that nobody accounts for. */
  loss: number;
  standpipes: number;
  /** Months at whose window end the inlet was read (after the reading on 31 July). */
  readMonths: readonly NrwMonth[];
  /** The balances computed, oldest first; the last one is what the list of DMAs shows. */
  balances: readonly { month: NrwMonth; expected: BalanceStatus }[];
}

const ok = (month: NrwMonth) => ({ month, expected: "ok" as const });

/*
 * The list of DMAs shows each one's newest window: DMA-01 October (ok), DMA-02 November so far (low coverage,
 * nothing is billed yet) and DMA-03, whose inlet has not been read since August, October (incomplete).
 */
export const DMA_SETUPS: readonly DmaSetup[] = [
  { code: "DMA-01", loss: 0.24, standpipes: 2, readMonths: ["2026-08", "2026-09", "2026-10"], balances: [ok("2026-08"), ok("2026-09"), ok("2026-10")] },
  {
    code: "DMA-02",
    loss: 0.31,
    standpipes: 1,
    readMonths: ["2026-08", "2026-09", "2026-10", "2026-11"],
    balances: [ok("2026-08"), ok("2026-09"), ok("2026-10"), { month: "2026-11", expected: "low_coverage" }],
  },
  { code: "DMA-03", loss: 0.27, standpipes: 0, readMonths: ["2026-08"], balances: [ok("2026-08"), { month: "2026-10", expected: "incomplete" }] },
];

/** What the zone's billed accounts used in a month, in units. */
export function dmaUse(plan: Pick<Plan, "routes" | "accounts">, history: HistoryPlan, dmaCode: string, month: HistoryMonth): number {
  const route = plan.routes.find((r) => r.dmaCode === dmaCode)?.name;
  if (!route) throw new Error(`BWP NRW: no route has ${dmaCode}`);
  const billed = new Set(history.billed);
  return plan.accounts.filter((a) => a.route === route && billed.has(a.number)).reduce((sum, a) => sum + unitsUsed(history.read.get(a.number)!, month), 0);
}

/** What entered the zone in a window: what was used and assumed, plus the loss. November runs at October's rate. */
export function inflow(plan: Pick<Plan, "routes" | "accounts">, history: HistoryPlan, dma: DmaSetup, month: NrwMonth): number {
  const monthly = dmaUse(plan, history, dma.code, month === "2026-11" ? "2026-10" : month) + dma.standpipes * STANDPIPE.unitsPerMonth;
  const share = month === "2026-11" ? Number(NRW_WINDOWS[month].to.slice(-2)) / 30 : 1;
  return Math.ceil((monthly * share) / (1 - dma.loss));
}

export interface BulkSeries {
  /** The dial at installation, two days before the first reading. */
  initial: number;
  installedOn: string;
  readings: { date: string; value: number }[];
}

/** The inlet's dial: on 31 July, then at the end of each window read. */
export function bulkSeries(plan: Pick<Plan, "routes" | "accounts">, history: HistoryPlan, dma: DmaSetup): BulkSeries {
  const base = 100_000 * (DMA_SETUPS.indexOf(dma) + 1);
  let dial = base;
  const readings = [{ date: BEFORE, value: base }];
  for (const month of dma.readMonths) {
    dial += inflow(plan, history, dma, month);
    readings.push({ date: NRW_WINDOWS[month].to, value: dial });
  }
  // The same daily rate before the first reading, so no reading looks out of range (M-05).
  return { initial: base - 2 * Math.round(inflow(plan, history, dma, "2026-08") / 31), installedOn: "2026-07-29", readings };
}
