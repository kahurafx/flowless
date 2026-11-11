import { z } from "zod";
import { procedureEnv } from "../../kernel/action-env";
import { router } from "../../trpc";
import { createBatch, createInput, downloadTemplate, errorListInput, errorReport, errorReportInput, listBatches, listErrors, listInput, listTemplates, mappingInput, requestStage, requestValidate, setMapping, stageInput } from "./batches";
import { commitInput, requestCommit } from "./commit";
import { scanNoBaseline } from "./baseline";
import { migrationProcedures as p } from "./procedures";
import { acceptInput, acceptVariance, readiness, reconciliationReport, reverseInput, reverseVariance, scopeInput, signOffAccounts, signOffInput } from "./reconciliation";
import { listPeriods, parallelRunCsv, parallelRunReport, periodInput } from "./parallel-run";
import { replayInput, replayVerification } from "./replay";
import { rollbackBatch } from "./rollback";
import { batchView } from "./store";
import { dryRun } from "./validate";

const batchId = z.object({ batchId: z.uuid() });

/**
 * The Migration router (Q-01 to Q-08), mounted at `migration`. Upload the files to the file subject `import_batch`
 * (its id is the batch id), then `batches.stage`, check `batches.get`, fix the mapping, `batches.validate`,
 * `batches.dryRun`, `batches.commit`; `batches.rollback` undoes a batch.
 */
export const migrationRouter = router({
  templates: router({
    /** Q-01: the entities that can be imported now, with their columns. */
    list: p.read.query(({ ctx }) => listTemplates(ctx.tx)),
    /** Q-01: a CSV template for one entity. */
    download: p.read.input(z.object({ entity: z.string() })).query(({ ctx, input }) => downloadTemplate(ctx.tx, input.entity)),
  }),
  batches: router({
    list: p.read.input(listInput.optional()).query(({ ctx, input }) => listBatches(ctx.tx, input ?? listInput.parse({}))),
    /** Counts per entity, the files read, the mapping and the state. */
    get: p.read.input(batchId).query(({ ctx, input }) => batchView(ctx.tx, input.batchId)),
    create: p.run.input(createInput).mutation(({ ctx, input }) => createBatch(procedureEnv(ctx), input)),
    /** Q-02: reads the uploaded files into staged rows (a worker job). */
    stage: p.run.input(stageInput).mutation(({ ctx, input }) => requestStage(procedureEnv(ctx), input)),
    /** Q-01: changes the column mapping of one entity; the batch is validated again. */
    setMapping: p.run.input(mappingInput).mutation(({ ctx, input }) => setMapping(procedureEnv(ctx), input)),
    /** Q-02: checks every staged row with its loader (a worker job). */
    validate: p.run.input(batchId).mutation(({ ctx, input }) => requestValidate(procedureEnv(ctx), input.batchId)),
    /** Q-02: what a commit would do, per entity: create, skip as already imported, errors. */
    dryRun: p.run.input(batchId).mutation(({ ctx, input }) => dryRun(procedureEnv(ctx), input.batchId)),
    /** Q-02: commits in chunks in dependency order (a worker job); running it again is safe. */
    commit: p.run.input(commitInput).mutation(({ ctx, input }) => requestCommit(procedureEnv(ctx), input)),
    /** Q-02: removes only what the batch created, or refuses with the reason. */
    rollback: p.rollback.input(batchId.extend({ reason: z.string().trim().min(1).max(500) })).mutation(({ ctx, input }) => rollbackBatch(procedureEnv(ctx), input.batchId, input.reason)),
  }),
  /** Q-06: the per-account gate between the imported ledger and the legacy closing balance. */
  reconciliation: router({
    /** Per account: computed closing, legacy closing, difference, status, who accepted what and why. Derived; writes nothing. */
    report: p.read.input(scopeInput.optional()).query(({ ctx, input }) => reconciliationReport(ctx.tx, input ?? {})),
    /** Accepts the difference as an explicit legacy-variance line (reason required, audited). */
    accept: p.acceptVariance.input(acceptInput).mutation(({ ctx, input }) => acceptVariance(procedureEnv(ctx), input)),
    /** Undoes an accepted variance by a reversal entry. */
    reverse: p.acceptVariance.input(reverseInput).mutation(({ ctx, input }) => reverseVariance(procedureEnv(ctx), input)),
    /** Go-live sign-off; refused for any account that is not reconciled or carrying an accepted variance. */
    signOff: p.run.input(signOffInput).mutation(({ ctx, input }) => signOffAccounts(procedureEnv(ctx), input)),
    /** Q-06 to Q-08: counts for the cutover and the CSV of every account. */
    readiness: p.read.input(scopeInput.optional()).query(({ ctx, input }) => readiness(ctx.tx, input ?? {})),
  }),
  /** Q-10: legacy figures (the comparison-only entity `parallel_run_legacy`) against Flowless for the same accounts and period. */
  parallelRun: router({
    /** The months a comparison file was imported for. */
    periods: p.read.query(({ ctx }) => listPeriods(ctx.tx)),
    /** Counts, closing balances and last-cycle billing per account, with a summary and the top differences. Derived; writes nothing. */
    report: p.read.input(periodInput).query(({ ctx, input }) => parallelRunReport(ctx.tx, input)),
    /** The same report as a downloadable CSV. */
    csv: p.read.input(periodInput).query(({ ctx, input }) => parallelRunCsv(ctx.tx, input)),
  }),
  /** NF-61: imported invoices priced again by the billing engine and compared with what the legacy system charged. Writes nothing. */
  replay: router({
    verify: p.read.input(replayInput.optional()).query(({ ctx, input }) => replayVerification(ctx.tx, ctx.organizationId, input ?? {})),
  }),
  baseline: router({
    /** Q-08: holds active metered accounts with no trusted last reading as NO_BASELINE exceptions; resolves the ones that now have one. */
    scan: p.run.mutation(({ ctx }) => scanNoBaseline(procedureEnv(ctx))),
  }),
  errors: router({
    list: p.read.input(errorListInput).query(({ ctx, input }) => listErrors(ctx.tx, input)),
    /** Q-02: the error report as a downloadable CSV. */
    report: p.read.input(errorReportInput).query(({ ctx, input }) => errorReport(ctx.tx, input.batchId)),
  }),
});
