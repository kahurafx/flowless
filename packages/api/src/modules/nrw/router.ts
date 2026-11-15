import { todayIn } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { procedureEnv } from "../../kernel/action-env";
import { areasById } from "../../kernel/areas";
import { readSetting } from "../../kernel/config-store";
import { regionalSetting } from "../../kernel/regional";
import { moduleProcedure, router } from "../../trpc";
import { computeBalances } from "./balance";
import { syncNrwExceptions } from "./exceptions";
import { balanceById, balanceHistory, componentsById, componentsFor, computeInput, covers, historyInput, latestBalances, listInput, present } from "./queries";

/**
 * The NRW router (R-01), mounted at `nrw`. Licence first, then the permission:
 * - `nrw:read`: `balance.list` (the latest balance of each DMA), `balance.get` (with its loss components), `balance.components`, `balance.history` (with the apparent and real totals).
 * - `nrw:run`: `balance.compute` (one DMA or all; stores a balance only when its inputs changed).
 * A limited member (K-03) sees and computes only the DMAs their area scope covers; a route-only scope covers none.
 */
const read = moduleProcedure("nrw", "nrw:read");
const run = moduleProcedure("nrw", "nrw:read", "nrw:run");

const MAX_WINDOW_DAYS = 366;

export const nrwRouter = router({
  balance: router({
    list: read.input(listInput).query(async ({ ctx, input }) => latestBalances(ctx.tx, await ctx.scope(), input)),

    get: read.input(z.object({ id: z.uuid() })).query(async ({ ctx, input }) => {
      const found = await balanceById(ctx.tx, await ctx.scope(), input.id);
      if (!found) throw new TRPCError({ code: "NOT_FOUND", message: "Water balance not found" });
      return found;
    }),

    components: read.input(z.object({ id: z.uuid() })).query(async ({ ctx, input }) => {
      const found = await componentsById(ctx.tx, await ctx.scope(), input.id);
      if (!found) throw new TRPCError({ code: "NOT_FOUND", message: "Water balance not found" });
      return found;
    }),

    history: read.input(historyInput).query(async ({ ctx, input }) => balanceHistory(ctx.tx, await ctx.scope(), input)),

    compute: run.input(computeInput).mutation(async ({ ctx, input }) => {
      if ((input.from === undefined) !== (input.to === undefined)) throw new TRPCError({ code: "BAD_REQUEST", message: "Give both ends of the window, or neither" });
      if (input.from && input.to) {
        const days = (Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 + 1;
        if (days < 1) throw new TRPCError({ code: "BAD_REQUEST", message: "The window ends before it starts" });
        if (days > MAX_WINDOW_DAYS) throw new TRPCError({ code: "BAD_REQUEST", message: `A window is at most ${MAX_WINDOW_DAYS} days` });
        const timeZone = (await readSetting(ctx.tx, regionalSetting)).value.timeZone;
        if (input.to > todayIn(timeZone)) throw new TRPCError({ code: "BAD_REQUEST", message: "The window cannot end in the future" });
      }
      const scope = await ctx.scope();
      if (input.dmaId) {
        const area = (await areasById(ctx.tx, [input.dmaId])).get(input.dmaId);
        if (!area || area.level !== "dma" || !covers(scope, input.dmaId)) throw new TRPCError({ code: "NOT_FOUND", message: "DMA not found" });
      }
      const env = procedureEnv(ctx);
      const done = await computeBalances(env, { ...(input.dmaId ? { dmaIds: [input.dmaId] } : {}), ...(input.from && input.to ? { from: input.from, to: input.to } : {}), trigger: "manual", scope });
      // The exception queue follows the latest balances.
      const timeZone = (await readSetting(ctx.tx, regionalSetting)).value.timeZone;
      await syncNrwExceptions(env, todayIn(timeZone));
      const names = await areasById(ctx.tx, done.balances.map((b) => b.run.dmaId));
      const comps = await componentsFor(ctx.tx, done.balances.map((b) => b.run.id));
      return { window: done.window, balances: done.balances.map((b) => ({ ...present(b.run, names.get(b.run.dmaId)?.name ?? "DMA"), replayed: b.replayed, components: comps.get(b.run.id) ?? [] })) };
    }),
  }),
});
