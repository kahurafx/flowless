import { collectionRun } from "@flowless/db/schema/collections";
import { desc } from "drizzle-orm";
import { z } from "zod";
import { procedureEnv } from "../../kernel/action-env";
import { router } from "../../trpc";
import { accountRefsById } from "../accounts";
import { cancelCommitment, checkCommitments, commitmentCreateInput, commitmentFilter, createCommitment, getCommitment, listCommitments } from "./commitments";
import { todayOf } from "./common";
import { disconnectionList } from "./disconnection";
import { runEvaluation } from "./evaluate";
import { exclusionsFor } from "./exclusions";
import { collectionsProcedures as p } from "./procedures";
import { eventsOf, getTask, listTasks, moveTask, presentTask, presentTaskEvent, taskFilter } from "./tasks";

const id = z.object({ id: z.uuid() });
/** The client-minted id of the step: the same id again is a replay. */
const step = { eventId: z.uuid().optional() };
/** `cleared` and `superseded` are the system's closing reasons. */
const staffOutcome = z.enum(["paid", "promised", "unreachable", "refused", "disputed", "no_action", "other"]);
const text = z.string().trim().min(1).max(500);

/**
 * The Collections router (D-01, D-02), mounted at `collections`. Tasks are worked step by step (every step a
 * logged event); the evaluation run raises them from Billing's arrears; commitments are promises with a
 * schedule whose status is derived. Disconnection itself is Work Orders' (N5): this module says who may be
 * listed and why others may not.
 */
export const collectionsRouter = router({
  tasks: router({
    list: p.read.input(taskFilter.default({ limit: 100, offset: 0 })).query(async ({ ctx, input }) => {
      const rows = await listTasks(ctx.tx, input);
      const refs = await accountRefsById(ctx.tx, [...new Set(rows.map((r) => r.accountId))]);
      return rows.map((r) => presentTask(r, refs.get(r.accountId)));
    }),
    get: p.read.input(id).query(async ({ ctx, input }) => {
      const row = await getTask(ctx.tx, input.id);
      const refs = await accountRefsById(ctx.tx, [row.accountId]);
      return { ...presentTask(row, refs.get(row.accountId)), events: (await eventsOf(ctx.tx, row.id)).map(presentTaskEvent) };
    }),
    assign: p.manage.input(z.object({ id: z.uuid(), assigneeUserId: z.uuid(), ...step })).mutation(async ({ ctx, input }) => presentTask((await moveTask(procedureEnv(ctx), input.id, { id: input.eventId, kind: "assigned", assigneeUserId: input.assigneeUserId })).task)),
    start: p.manage.input(z.object({ id: z.uuid(), ...step })).mutation(async ({ ctx, input }) => presentTask((await moveTask(procedureEnv(ctx), input.id, { id: input.eventId, kind: "started" })).task)),
    note: p.manage.input(z.object({ id: z.uuid(), note: text, ...step })).mutation(async ({ ctx, input }) => presentTask((await moveTask(procedureEnv(ctx), input.id, { id: input.eventId, kind: "noted", note: input.note })).task)),
    complete: p.manage
      .input(z.object({ id: z.uuid(), outcome: staffOutcome, note: text.optional(), ...step }))
      .mutation(async ({ ctx, input }) => presentTask((await moveTask(procedureEnv(ctx), input.id, { id: input.eventId, kind: "completed", outcome: input.outcome, note: input.note })).task)),
    cancel: p.manage.input(z.object({ id: z.uuid(), note: text, ...step })).mutation(async ({ ctx, input }) => presentTask((await moveTask(procedureEnv(ctx), input.id, { id: input.eventId, kind: "cancelled", note: input.note })).task)),
  }),

  runs: router({
    list: p.read.input(z.object({ limit: z.number().int().min(1).max(100).default(30) }).default({ limit: 30 })).query(({ ctx, input }) => ctx.tx.select().from(collectionRun).orderBy(desc(collectionRun.createdAt)).limit(input.limit)),
    /** What a run would do today, or on `asOf`: nothing is written. */
    preview: p.read.input(z.object({ asOf: z.iso.date().optional() }).default({})).query(({ ctx, input }) => runEvaluation(procedureEnv(ctx), { trigger: "manual", dryRun: true, asOf: input.asOf })),
    /** Runs the evaluation now (the daily job runs the same code). Repeating it creates nothing new. */
    evaluate: p.manage.input(z.object({ asOf: z.iso.date().optional() }).default({})).mutation(({ ctx, input }) => runEvaluation(procedureEnv(ctx), { trigger: "manual", asOf: input.asOf })),
  }),

  commitments: router({
    list: p.read.input(commitmentFilter.default({ limit: 100, offset: 0 })).query(({ ctx, input }) => listCommitments(ctx.tx, input)),
    get: p.read.input(id).query(({ ctx, input }) => getCommitment(ctx.tx, input.id)),
    create: p.manage.input(commitmentCreateInput).mutation(({ ctx, input }) => createCommitment(procedureEnv(ctx), input)),
    cancel: p.manage.input(z.object({ id: z.uuid(), note: text })).mutation(({ ctx, input }) => cancelCommitment(procedureEnv(ctx), input)),
    /** Runs the daily default check now. */
    check: p.manage.mutation(async ({ ctx }) => checkCommitments(procedureEnv(ctx), await todayOf(ctx.tx))),
  }),

  disconnection: router({
    /** Accounts at a disconnection stage, split into eligible and excluded with the reasons. */
    list: p.read.input(z.object({ asOf: z.iso.date().optional(), limit: z.number().int().min(1).max(2000).optional(), offset: z.number().int().min(0).optional() }).default({})).query(({ ctx, input }) => disconnectionList(ctx.tx, input)),
  }),

  exclusions: router({
    /** Why these accounts are kept off disconnection lists today (empty for an account with no reason). */
    forAccounts: p.read.input(z.object({ accountIds: z.array(z.uuid()).min(1).max(200) })).query(async ({ ctx, input }) => {
      const found = await exclusionsFor(ctx.tx, input.accountIds, await todayOf(ctx.tx));
      return input.accountIds.map((accountId) => ({ accountId, reasons: found.get(accountId) ?? [] }));
    }),
  }),
});
