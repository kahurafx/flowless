import type { Transaction } from "@flowless/db";
import { collectionRun } from "@flowless/db/schema/collections";
import { SERVICE_REQUEST_KINDS, WRITE_OFF_KINDS } from "@flowless/shared-types";
import { desc } from "drizzle-orm";
import { z } from "zod";
import { procedureEnv } from "../../kernel/action-env";
import type { WorkRegistry } from "../../kernel/work";
import { moduleProcedure, router } from "../../trpc";
import { TRPCError } from "@trpc/server";
import { readSetting } from "../../kernel/config-store";
import { accountRefsById, accountVisibleTo, visibleAccountIds } from "../accounts";
import { writeOffPosition } from "../billing";
import { ageingCsv, ageingInput, debtorAgeing } from "./ageing-report";
import { writeOffSetting } from "./write-off-config";
import { commitmentsSetting } from "./settings";
import { attemptPost, eventsOfRequest, getRequest, listWriteOffs, presentRequests, requestInput, requestWriteOff } from "./write-offs";
import { disconnectionCsv, listRequests, raiseDisconnectionJobs, raiseReconnectionJob, recordManualDisconnection, recordManualReconnection } from "./service-requests";
import { cancelCommitment, checkCommitments, commitmentCreateInput, commitmentFilter, createCommitment, getCommitment, listCommitments } from "./commitments";
import { todayOf } from "./common";
import { disconnectionList } from "./disconnection";
import { cancelDispute, decideDispute, decideInput, disputeEvents, disputeFilter, findingInput, getDispute, inspectionPending, linkDispute, listDisputes, noteDispute, openDispute, openInput, presentDispute, presentDisputeEvent, recordFinding, requestInspection, retryRebate } from "./disputes";
import { runEvaluation } from "./evaluate";
import { exclusionsFor } from "./exclusions";
import { finalBillReview, reviewInput } from "./final-bill-review";
import { collectionsProcedures as p } from "./procedures";
import { eventsOf, getTask, listTasks, moveTask, presentTask, presentTaskEvent, taskFilter } from "./tasks";
import { organizationTimeZone } from "../../kernel/regional";

const id = z.object({ id: z.uuid() });
/** The client-minted id of the step: the same id again is a replay. */
const step = { eventId: z.uuid().optional() };
/** `cleared` and `superseded` are the system's closing reasons. */
const staffOutcome = z.enum(["paid", "promised", "unreachable", "refused", "disputed", "no_action", "other"]);
const text = z.string().trim().min(1).max(500);
/** The final dial (or the dial found) of a metered account (B-12); without a final dial the final bill waits in Billing's pending queue. */
const dial = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * The Collections router (D-01, D-02), mounted at `collections`. Tasks are worked step by step (every step a
 * logged event); the evaluation run raises them from Billing's arrears; commitments are promises with a
 * schedule whose status is derived. Disconnection itself is Work Orders' (N5): this module says who may be
 * listed and why others may not.
 */
/** Office actions on a status also need `accounts:change_status`, like Billing's disconnection; they carry the viewer's scope. */
const office = moduleProcedure("collections", "collections:read", "collections:manage", "accounts:change_status").use(async ({ ctx, next }) =>
  next({ ctx: { viewer: { userId: ctx.session.user.id, scope: await ctx.scope() } } }),
);

/** Reads and changes that must honour the member's account scope (K-03) carry the viewer. */
const readScoped = p.read.use(async ({ ctx, next }) => next({ ctx: { viewer: { userId: ctx.session.user.id, scope: await ctx.scope() } } }));
const manageScoped = p.manage.use(async ({ ctx, next }) => next({ ctx: { viewer: { userId: ctx.session.user.id, scope: await ctx.scope() } } }));

const reviewScoped = moduleProcedure("collections", "collections:read", "billing:read").use(async ({ ctx, next }) =>
  next({ ctx: { viewer: { userId: ctx.session.user.id, scope: await ctx.scope() } } }),
);

/** The task after a step, as the screens show it. */
const moved = async (tx: Transaction, step: Awaited<ReturnType<typeof moveTask>>) => presentTask(step.task, await organizationTimeZone(tx));

export const createCollectionsRouter =(work: WorkRegistry) => router({
  tasks: router({
    list: p.read.input(taskFilter.default({ limit: 100, offset: 0 })).query(async ({ ctx, input }) => {
      const rows = await listTasks(ctx.tx, input);
      const refs = await accountRefsById(ctx.tx, [...new Set(rows.map((r) => r.accountId))]);
      const timeZone = await organizationTimeZone(ctx.tx);
      return rows.map((r) => presentTask(r, timeZone, refs.get(r.accountId)));
    }),
    get: p.read.input(id).query(async ({ ctx, input }) => {
      const row = await getTask(ctx.tx, input.id);
      const refs = await accountRefsById(ctx.tx, [row.accountId]);
      return { ...presentTask(row, await organizationTimeZone(ctx.tx), refs.get(row.accountId)), events: (await eventsOf(ctx.tx, row.id)).map(presentTaskEvent) };
    }),
    assign: p.manage.input(z.object({ id: z.uuid(), assigneeUserId: z.uuid(), ...step })).mutation(async ({ ctx, input }) => moved(ctx.tx, await moveTask(procedureEnv(ctx), input.id, { id: input.eventId, kind: "assigned", assigneeUserId: input.assigneeUserId }))),
    start: p.manage.input(z.object({ id: z.uuid(), ...step })).mutation(async ({ ctx, input }) => moved(ctx.tx, await moveTask(procedureEnv(ctx), input.id, { id: input.eventId, kind: "started" }))),
    note: p.manage.input(z.object({ id: z.uuid(), note: text, ...step })).mutation(async ({ ctx, input }) => moved(ctx.tx, await moveTask(procedureEnv(ctx), input.id, { id: input.eventId, kind: "noted", note: input.note }))),
    complete: p.manage
      .input(z.object({ id: z.uuid(), outcome: staffOutcome, note: text.optional(), ...step }))
      .mutation(async ({ ctx, input }) => moved(ctx.tx, await moveTask(procedureEnv(ctx), input.id, { id: input.eventId, kind: "completed", outcome: input.outcome, note: input.note }))),
    cancel: p.manage.input(z.object({ id: z.uuid(), note: text, ...step })).mutation(async ({ ctx, input }) => moved(ctx.tx, await moveTask(procedureEnv(ctx), input.id, { id: input.eventId, kind: "cancelled", note: input.note }))),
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
    /** The kinds offered and the grace days, for the "new commitment" form (the setting itself needs `settings:manage`). */
    kinds: p.read.query(async ({ ctx }) => {
      const { graceDays, kinds } = (await readSetting(ctx.tx, commitmentsSetting)).value;
      return { graceDays, kinds: kinds.filter((k) => k.active) };
    }),
    create: p.manage.input(commitmentCreateInput).mutation(({ ctx, input }) => createCommitment(procedureEnv(ctx), input)),
    cancel: p.manage.input(z.object({ id: z.uuid(), note: text })).mutation(({ ctx, input }) => cancelCommitment(procedureEnv(ctx), input)),
    /** Runs the daily default check now. */
    check: p.manage.mutation(async ({ ctx }) => checkCommitments(procedureEnv(ctx), await todayOf(ctx.tx))),
  }),

  disconnection: router({
    /** Accounts at a disconnection stage, split into eligible and excluded with the reasons. */
    list: p.read.input(z.object({ asOf: z.iso.date().optional(), limit: z.number().int().min(1).max(2000).optional(), offset: z.number().int().min(0).optional() }).default({})).query(({ ctx, input }) => disconnectionList(ctx.tx, input)),
    /** The whole list as CSV for printing (D-01): eligible first, then the excluded with their reasons. */
    export: p.read.query(async ({ ctx }) => {
      const eligible: Awaited<ReturnType<typeof disconnectionList>>["eligible"] = [];
      const excluded: Awaited<ReturnType<typeof disconnectionList>>["excluded"] = [];
      for (let offset = 0; ; ) {
        const page = await disconnectionList(ctx.tx, { offset });
        eligible.push(...page.eligible);
        excluded.push(...page.excluded);
        if (page.nextOffset === null) return { filename: `disconnection-list-${page.asOf}.csv`, csv: disconnectionCsv({ eligible, excluded }), eligible: eligible.length, excluded: excluded.length };
        offset = page.nextOffset;
      }
    }),
    /** Raises a disconnection job per selected task through Work Orders (D-03); exclusions and arrears are re-checked now. */
    raiseJobs: p.manage
      .input(z.object({ taskIds: z.array(z.uuid()).min(1).max(200), assigneeId: z.uuid().nullable().optional(), dueAt: z.date().optional() }))
      .mutation(({ ctx, input }) => raiseDisconnectionJobs(procedureEnv(ctx), work, input)),
    /** The office confirms a disconnection itself (Work Orders off, or no visit needed): Accounts' command runs at once. */
    recordManual: office
      .input(z.object({ taskId: z.uuid(), reason: text, id: z.uuid().optional(), dial: dial.optional(), rollover: z.boolean().optional() }))
      .mutation(({ ctx, input }) => recordManualDisconnection(procedureEnv(ctx), ctx.viewer, input)),
  }),

  reconnection: router({
    /** Raises a reconnection job once the arrears are paid or a commitment is in good standing. */
    raise: p.manage.input(z.object({ accountId: z.uuid(), note: text.optional(), assigneeId: z.uuid().nullable().optional() })).mutation(({ ctx, input }) => raiseReconnectionJob(procedureEnv(ctx), work, input)),
    recordManual: office.input(z.object({ accountId: z.uuid(), reason: text, id: z.uuid().optional(), dial: dial.optional() })).mutation(({ ctx, input }) => recordManualReconnection(procedureEnv(ctx), ctx.viewer, input)),
  }),

  disputes: router({
    list: p.read.input(disputeFilter.default({ limit: 100, offset: 0 })).query(async ({ ctx, input }) => {
      const rows = await listDisputes(ctx.tx, input);
      const refs = await accountRefsById(ctx.tx, [...new Set(rows.map((r) => r.accountId))]);
      return rows.map((r) => presentDispute(r, refs.get(r.accountId)));
    }),
    get: p.read.input(id).query(async ({ ctx, input }) => {
      const row = await getDispute(ctx.tx, input.id);
      const refs = await accountRefsById(ctx.tx, [row.accountId]);
      const events = await disputeEvents(ctx.tx, row.id);
      return { ...presentDispute(row, refs.get(row.accountId)), inspectionPending: inspectionPending(row, events), events: events.map(presentDisputeEvent) };
    }),
    open: p.manage.input(openInput).mutation(async ({ ctx, input }) => {
      const { dispute, replayed } = await openDispute(procedureEnv(ctx), input);
      return { ...presentDispute(dispute), replayed };
    }),
    link: p.manage.input(z.object({ id: z.uuid(), complaintId: z.uuid().optional(), disagreementId: z.uuid().optional(), ...step })).mutation(async ({ ctx, input }) => presentDispute((await linkDispute(procedureEnv(ctx), input.id, input)).dispute)),
    note: p.manage.input(z.object({ id: z.uuid(), note: text, ...step })).mutation(async ({ ctx, input }) => presentDispute((await noteDispute(procedureEnv(ctx), input.id, input)).dispute)),
    cancel: p.manage.input(z.object({ id: z.uuid(), note: text, ...step })).mutation(async ({ ctx, input }) => presentDispute((await cancelDispute(procedureEnv(ctx), input.id, input)).dispute)),
    /** Raises a `dispute_inspection` job (photos, GPS, finding) through Work Orders; with Work Orders off, record the finding by hand. */
    requestInspection: p.manage.input(z.object({ id: z.uuid(), assigneeId: z.uuid().nullable().optional(), dueAt: z.date().optional() })).mutation(({ ctx, input }) => requestInspection(procedureEnv(ctx), work, input.id, input)),
    recordFinding: p.manage.input(findingInput.extend({ id: z.uuid() })).mutation(async ({ ctx, input }) => presentDispute((await recordFinding(procedureEnv(ctx), input.id, input)).dispute)),
    /** Decides the outcome: a rejection closes the case; upheld or partly asks for the rebate's approval (K-05). */
    decide: p.manage.input(decideInput.extend({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
      const result = await decideDispute(procedureEnv(ctx), input.id, input);
      return { status: result.status, dispute: presentDispute(result.dispute), approvalId: "approvalId" in result ? result.approvalId : null, rebateAmount: "rebateAmount" in result ? result.rebateAmount : null };
    }),
    /** Posts an approved rebate again after DISPUTE_REBATE_FAILED. */
    retryRebate: p.manage.input(id).mutation(({ ctx, input }) => retryRebate(procedureEnv(ctx), input.id)),
  }),

  requests: router({
    list: p.read
      .input(z.object({ open: z.boolean().optional(), kind: z.enum(SERVICE_REQUEST_KINDS).optional(), accountId: z.uuid().optional(), limit: z.number().int().min(1).max(500).default(100) }).default({ limit: 100 }))
      .query(({ ctx, input }) => listRequests(ctx.tx, input)),
  }),

  /** D-05: write-off and penalty waiver by reason code and approval; the credit is posted through Billing when the approval lands. */
  writeOffs: router({
    /** The reasons that can be used, per kind (from the setting), for the request form. */
    reasons: readScoped.input(z.object({ kind: z.enum(WRITE_OFF_KINDS).optional() }).default({})).query(async ({ ctx, input }) =>
      (await readSetting(ctx.tx, writeOffSetting)).value.reasons.filter((r) => r.active && (!input.kind || r.kinds.includes(input.kind))),
    ),
    /** What a write-off or a waiver can reach on the account now. */
    position: readScoped.input(z.object({ accountId: z.uuid() })).query(async ({ ctx, input }) => {
      if (!(await accountVisibleTo(ctx.tx, ctx.viewer, input.accountId))) throw new TRPCError({ code: "NOT_FOUND", message: "Account not found" });
      return writeOffPosition(ctx.tx, input.accountId);
    }),
    list: readScoped
      .input(z.object({ accountId: z.uuid().optional(), kind: z.enum(WRITE_OFF_KINDS).optional(), limit: z.number().int().min(1).max(200).default(50), offset: z.number().int().min(0).default(0) }).default({ limit: 50, offset: 0 }))
      .query(async ({ ctx, input }) => listWriteOffs(ctx.tx, input, ctx.viewer.scope.kind === "all" ? undefined : await visibleAccountIds(ctx.tx, ctx.viewer))),
    get: readScoped.input(id).query(async ({ ctx, input }) => {
      const row = await getRequest(ctx.tx, input.id);
      if (!(await accountVisibleTo(ctx.tx, ctx.viewer, row.accountId))) throw new TRPCError({ code: "NOT_FOUND", message: "Request not found" });
      return (await presentRequests(ctx.tx, [row]))[0]!;
    }),
    /** Asks for approval (K-05: the request kind's levels and amount thresholds). Client-minted id: a repeat is a replay. */
    request: manageScoped.input(requestInput).mutation(async ({ ctx, input }) => {
      const result = await requestWriteOff({ env: procedureEnv(ctx), viewer: ctx.viewer, askApproval: (def, req) => ctx.requestApproval(def, req) }, input);
      return { replayed: result.replayed, ...(await presentRequests(ctx.tx, [result.request]))[0]! };
    }),
    /** Tries the posting again for an approved request that is not posted (after the cause shown in the exception is fixed). */
    retryPost: manageScoped.input(id).mutation(async ({ ctx, input }) => {
      const row = await getRequest(ctx.tx, input.id);
      if (!(await accountVisibleTo(ctx.tx, ctx.viewer, row.accountId))) throw new TRPCError({ code: "NOT_FOUND", message: "Request not found" });
      const result = await attemptPost(procedureEnv(ctx), row);
      return { ...result, events: (await eventsOfRequest(ctx.tx, row.id)).length };
    }),
  }),

  /** D-06: debtor ageing by zone, category and collector, derived from Billing's open items; CSV for export. */
  ageing: router({
    report: readScoped.input(ageingInput.default({ groupBy: ["zone"], limit: 200, offset: 0 })).query(({ ctx, input }) => debtorAgeing(ctx.tx, ctx.organizationId, ctx.viewer, input)),
    export: readScoped.input(ageingInput.pick({ asOf: true, groupBy: true }).default({ groupBy: ["zone"] })).query(({ ctx, input }) => ageingCsv(ctx.tx, ctx.organizationId, ctx.viewer, input)),
  }),

  /**
   * B-12: the month-open review of the period's disconnections and pending final bills. Read only; issuing and
   * skipping are `billing.finalBills.issue` / `.skip`. Needs `billing:read` too (it shows Billing's facts).
   */
  finalBillReview: router({
    list: reviewScoped.input(reviewInput).query(({ ctx, input }) => finalBillReview(ctx.tx, ctx.viewer, input)),
  }),

  exclusions: router({
    /** Why these accounts are kept off disconnection lists today (empty for an account with no reason). */
    forAccounts: p.read.input(z.object({ accountIds: z.array(z.uuid()).min(1).max(200) })).query(async ({ ctx, input }) => {
      const found = await exclusionsFor(ctx.tx, input.accountIds, await todayOf(ctx.tx));
      return input.accountIds.map((accountId) => ({ accountId, reasons: found.get(accountId) ?? [] }));
    }),
  }),
});
