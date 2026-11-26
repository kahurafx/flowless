/*
 * What every writer of the UAT data (step 6, docs/uat.md) is given. Each writer looks before it writes and
 * calls `ctx.as` only when it has something to do, so a second run changes nothing.
 */
import { jobs, runJobs } from "@flowless/api";
import type { BwpContext } from "../context";
import type { BwpSource } from "../customers";
import type { HistoryPlan } from "../history-plan";
import type { Scenarios } from "../scenarios-plan";
import type { Sheet } from "./sheet";

export interface AccountRef {
  number: string;
  id: string;
  customerId: string;
  servicePointId: string;
  /** The primary usable phone, as 254 digits (made up by the seed). */
  phone: string | null;
}

export interface Uat {
  ctx: BwpContext;
  source: BwpSource;
  history: HistoryPlan;
  picks: Scenarios;
  sheet: Sheet;
  account: (number: string) => Promise<AccountRef>;
  /** Route id by route code ("R-03"). */
  routeId: (code: string) => Promise<string>;
}

export function uatContext(ctx: BwpContext, source: BwpSource, history: HistoryPlan, picks: Scenarios, sheet: Sheet): Uat {
  return {
    ctx,
    source,
    history,
    picks,
    sheet,
    async account(number) {
      const found = await ctx.api.accounts.get({ number });
      const point = found.servicePoints[0];
      if (!point) throw new Error(`BWP UAT data: account ${number} has no service point`);
      return { number, id: found.id, customerId: found.customerId, servicePointId: point.id, phone: found.phone };
    },
    async routeId(code) {
      const route = (await ctx.api.hierarchy.routes({ includeArchived: false })).find((r) => r.code === code);
      if (!route) throw new Error(`BWP UAT data: no route ${code}`);
      return route.id;
    },
  };
}

/**
 * Delivers events and runs due jobs until nothing is left, as the worker would. A failed job comes back after a
 * wait, so this does not wait for it; `until` in a caller checks the state it needs.
 */
export async function settle(ctx: BwpContext): Promise<void> {
  for (let round = 0; round < 200; round += 1) {
    await ctx.drain();
    const result = await runJobs(ctx.db, jobs, { batch: 100, leaseSeconds: 60, concurrency: 4 });
    if (result.claimed === 0) break;
  }
  await ctx.drain();
}

/** Settles until `done` answers true; a job that failed is retried by the runner after 30 or 60 seconds. */
export async function settleUntil(ctx: BwpContext, what: string, done: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    await settle(ctx);
    if (await done()) return;
    if (Date.now() > deadline) throw new Error(`BWP UAT data: still waiting for ${what}; see the exception queue`);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}
