import type { Transaction } from "@flowless/db";
import { paymentEvent, statementBatch, statementCommit, statementRow, statementRowOutcome, type STATEMENT_OUTCOMES } from "@flowless/db/schema/payments";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { UserActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { raiseException } from "../../kernel/exception-store";
import { readUploadedFile } from "../../kernel/files";
import { defineFileSubject } from "../../kernel/file-subjects";
import { regionalSetting } from "../../kernel/regional";
import type { Storage } from "../../kernel/storage";
import { accountByNumber } from "../accounts";
import { paymentByAlias } from "./aliases";
import { ingestPayment } from "./ingest";
import { lockPayment } from "./store";
import { MAX_STATEMENT_ROWS, parseStatement, statementFormatSetting } from "./statement-format";

/*
 * Bank statement import (P-01, P-07). The file goes up through the kernel's file service under the
 * subject `payment_statement` (its id is the batch id, minted by the client). Then:
 *  1. `stageStatement` reads the CSV under the organization's `payments.statement_format`, validates
 *     every line and stores batch and rows (insert-only) with the errors. Nothing is posted.
 *  2. `previewStatement` is the dry run: what committing would do with each line, written nowhere.
 *  3. `commitStatement` sends every valid line through `ingestPayment` with the bank's reference as
 *     the provider reference, in the format's channel. A line the bank API (or an earlier file)
 *     already delivered is a repeat there: recorded as a duplicate and never posted again.
 *     One outcome row per line and one commit row per batch (a batch commits once).
 * All of it needs full scope: statement lines belong to no account until they are matched.
 */

export const STATEMENT_SUBJECT = "payment_statement";
const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const statementFileSubject = defineFileSubject({
  kind: STATEMENT_SUBJECT,
  module: "payments",
  label: "Bank statement",
  limits: { photos: 0, documents: 1, maxBytes: 5 * 1024 * 1024 },
  async authorize(ctx, subjectId, mode) {
    const notFound = () => new TRPCError({ code: "NOT_FOUND", message: "Statement not found" });
    if (!uuidLike.test(subjectId)) throw notFound();
    if (mode === "read" ? !ctx.permissions.has("payments:read") : !ctx.permissions.has("payments:reverse")) throw notFound();
    if ((await ctx.scope()).kind !== "all") throw notFound();
    return { manage: ctx.permissions.has("payments:reverse") };
  },
});

export const stageInputSchema = z.object({ batchId: z.uuid(), fileId: z.uuid() });
export const batchInputSchema = z.object({ batchId: z.uuid() });
export const commitInputSchema = z.object({ batchId: z.uuid(), allowErrors: z.boolean().default(false) });

export interface BatchSummary {
  batchId: string;
  fileName: string;
  channel: string;
  rowCount: number;
  validCount: number;
  errorCount: number;
  skippedCount: number;
  createdAt: Date;
  committedAt: Date | null;
}

const summaryOf = (b: typeof statementBatch.$inferSelect, committedAt: Date | null): BatchSummary => ({
  batchId: b.id,
  fileName: b.fileName,
  channel: b.channel,
  rowCount: b.rowCount,
  validCount: b.validCount,
  errorCount: b.errorCount,
  skippedCount: b.skippedCount,
  createdAt: b.createdAt,
  committedAt,
});

const noNul = (s: string | null) => (s === null ? null : s.split("\u0000").join(""));

function requireFullScope(scope: { kind: string }) {
  if (scope.kind !== "all") throw new TRPCError({ code: "FORBIDDEN", message: "Statement import needs access to the whole organization" });
}

export async function stageStatement(env: UserActionEnv, storage: Storage, scope: { kind: string }, rawInput: z.input<typeof stageInputSchema>): Promise<BatchSummary & { replayed: boolean; fileErrors: string[] }> {
  requireFullScope(scope);
  const input = stageInputSchema.parse(rawInput);
  const { tx, organizationId } = env;
  await lockPayment(tx, `statement:${input.batchId}`);
  const [existing] = await tx.select().from(statementBatch).where(eq(statementBatch.id, input.batchId));
  if (existing) {
    const [commit] = await tx.select().from(statementCommit).where(eq(statementCommit.batchId, existing.id));
    return { ...summaryOf(existing, commit?.committedAt ?? null), replayed: true, fileErrors: [] };
  }

  const format = (await readSetting(tx, statementFormatSetting)).value;
  const timeZone = (await readSetting(tx, regionalSetting)).value.timeZone;
  const { fileName, bytes } = await readUploadedFile(tx, storage, { fileId: input.fileId, subjectKind: STATEMENT_SUBJECT, subjectId: input.batchId });
  const parsed = parseStatement(new TextDecoder("utf-8").decode(bytes), format, timeZone);
  if (parsed.fileErrors.length) throw new TRPCError({ code: "BAD_REQUEST", message: `The statement does not match the configured format: ${parsed.fileErrors.join("; ")}` });
  if (parsed.rows.length === 0) throw new TRPCError({ code: "BAD_REQUEST", message: "The statement has no rows" });
  if (parsed.rows.length > MAX_STATEMENT_ROWS) throw new TRPCError({ code: "BAD_REQUEST", message: `A statement can have at most ${MAX_STATEMENT_ROWS} rows; split the file` });

  const skipped = parsed.rows.filter((r) => r.skipReason).length;
  const errors = parsed.rows.filter((r) => !r.skipReason && r.errors.length > 0).length;
  const [batch] = await tx
    .insert(statementBatch)
    .values({
      id: input.batchId,
      organizationId,
      fileId: input.fileId,
      fileName,
      channel: format.channel,
      format: format as unknown as Record<string, unknown>,
      rowCount: parsed.rows.length,
      validCount: parsed.rows.length - skipped - errors,
      errorCount: errors,
      skippedCount: skipped,
      createdByUserId: env.actor.userId,
    })
    .returning();
  for (let i = 0; i < parsed.rows.length; i += 500) {
    await tx.insert(statementRow).values(
      parsed.rows.slice(i, i + 500).map((r) => ({
        organizationId,
        batchId: input.batchId,
        rowNumber: r.rowNumber,
        raw: noNul(r.raw)!,
        reference: noNul(r.reference),
        amount: r.amount,
        currency: r.currency,
        occurredAt: r.occurredAt,
        accountReference: noNul(r.accountReference),
        payerName: noNul(r.payerName),
        payerPhone: noNul(r.payerPhone),
        errors: r.skipReason ? [] : r.errors,
        skipReason: r.skipReason,
      })),
    );
  }
  await env.audit({ action: "payments.statement_staged", subjectType: "payment_statement", subjectId: input.batchId, after: { fileName, rows: parsed.rows.length, errors, skipped } });
  return { ...summaryOf(batch!, null), replayed: false, fileErrors: [] };
}

async function loadBatch(tx: Transaction, batchId: string) {
  const [batch] = await tx.select().from(statementBatch).where(eq(statementBatch.id, batchId));
  if (!batch) throw new TRPCError({ code: "NOT_FOUND", message: "Statement not found" });
  const [commit] = await tx.select().from(statementCommit).where(eq(statementCommit.batchId, batchId));
  const rows = await tx.select().from(statementRow).where(eq(statementRow.batchId, batchId)).orderBy(asc(statementRow.rowNumber));
  return { batch, commit, rows };
}

export interface PreviewRow {
  rowNumber: number;
  reference: string | null;
  amount: bigint | null;
  accountReference: string | null;
  /** What committing would do. */
  action: "would_post" | "would_be_unmatched" | "duplicate" | "rejected" | "skipped";
  detail: string;
}

/** The dry run: for each line, what a commit would do now. Writes nothing. */
export async function previewStatement(tx: Transaction, scope: { kind: string }, batchId: string): Promise<{ summary: BatchSummary; counts: Record<PreviewRow["action"], number>; rows: PreviewRow[] }> {
  requireFullScope(scope);
  const { batch, commit, rows } = await loadBatch(tx, batchId);
  const counts: Record<PreviewRow["action"], number> = { would_post: 0, would_be_unmatched: 0, duplicate: 0, rejected: 0, skipped: 0 };
  const out: PreviewRow[] = [];
  for (const r of rows) {
    const base = { rowNumber: r.rowNumber, reference: r.reference, amount: r.amount, accountReference: r.accountReference };
    let row: PreviewRow;
    if (r.skipReason) row = { ...base, action: "skipped", detail: r.skipReason };
    else if (r.errors.length) row = { ...base, action: "rejected", detail: r.errors.join("; ") };
    else {
      const [original] = await tx
        .select({ id: paymentEvent.id })
        .from(paymentEvent)
        .where(and(eq(paymentEvent.channel, batch.channel), eq(paymentEvent.providerReference, r.reference!), isNull(paymentEvent.duplicateOfEventId)));
      const aliased = original ? undefined : await paymentByAlias(tx, r.reference!);
      if (original || aliased) row = { ...base, action: "duplicate", detail: `Already recorded as payment ${original?.id ?? aliased!.id}` };
      else {
        const account = r.accountReference ? await accountByNumber(tx, r.accountReference) : null;
        row = account
          ? { ...base, action: "would_post", detail: `Account ${account.number}` }
          : { ...base, action: "would_be_unmatched", detail: r.accountReference ? `No account has the number ${r.accountReference}` : "No account number on the line" };
      }
    }
    counts[row.action] += 1;
    out.push(row);
  }
  return { summary: summaryOf(batch, commit?.committedAt ?? null), counts, rows: out };
}

export const statementFailureKey = (batchId: string) => `payments.statement:${batchId}`;

export interface CommitResult {
  summary: BatchSummary;
  replayed: boolean;
  counts: Record<(typeof STATEMENT_OUTCOMES)[number], number>;
}

const zeroCounts = (): CommitResult["counts"] => ({ recorded: 0, advanced: 0, duplicate: 0, rejected: 0, skipped: 0, failed: 0 });

async function countsOf(tx: Transaction, batchId: string): Promise<CommitResult["counts"]> {
  const counts = zeroCounts();
  for (const o of await tx.select({ outcome: statementRowOutcome.outcome }).from(statementRowOutcome).where(eq(statementRowOutcome.batchId, batchId))) counts[o.outcome] += 1;
  return counts;
}

/**
 * Commits a staged batch once. A line that fails is recorded as `failed` with the reason (its
 * own savepoint rolls back, the others go on) and raises one exception for the batch, owned by
 * the person who committed it. Committing again replays.
 */
export async function commitStatement(env: UserActionEnv, scope: { kind: string }, rawInput: z.input<typeof commitInputSchema>): Promise<CommitResult> {
  requireFullScope(scope);
  const input = commitInputSchema.parse(rawInput);
  const { tx, organizationId } = env;
  await lockPayment(tx, `statement:${input.batchId}`);
  const { batch, commit, rows } = await loadBatch(tx, input.batchId);
  if (commit) return { summary: summaryOf(batch, commit.committedAt), replayed: true, counts: await countsOf(tx, batch.id) };
  if (batch.errorCount > 0 && !input.allowErrors) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: `${batch.errorCount} line(s) have errors; fix the file and stage it again, or commit the valid lines with allowErrors` });
  }

  const counts = zeroCounts();
  const outcomes: (typeof statementRowOutcome.$inferInsert)[] = [];
  const note = (r: typeof statementRow.$inferSelect, outcome: (typeof STATEMENT_OUTCOMES)[number], paymentEventId: string | null, detail: Record<string, unknown>) => {
    counts[outcome] += 1;
    outcomes.push({ organizationId, batchId: batch.id, rowNumber: r.rowNumber, outcome, paymentEventId, detail });
  };
  for (const r of rows) {
    if (r.skipReason) {
      note(r, "skipped", null, { reason: r.skipReason });
      continue;
    }
    if (r.errors.length) {
      note(r, "rejected", null, { errors: r.errors });
      continue;
    }
    try {
      const result = await tx.transaction((sp) =>
        ingestPayment(
          { ...env, tx: sp },
          {
            channel: batch.channel,
            providerReference: r.reference!,
            amount: r.amount!,
            currency: r.currency!,
            accountReference: r.accountReference,
            payerPhone: r.payerPhone,
            payerName: r.payerName,
            payload: { statement: { batchId: batch.id, rowNumber: r.rowNumber, raw: r.raw } },
            occurredAt: r.occurredAt!,
            state: "received",
            via: "statement",
          },
        ),
      );
      let amountDiffers = false;
      if (result.duplicateOfEventId) {
        const [original] = await tx.select({ amount: paymentEvent.amount, currency: paymentEvent.currency }).from(paymentEvent).where(eq(paymentEvent.id, result.duplicateOfEventId));
        amountDiffers = !!original && (original.amount !== r.amount || original.currency !== r.currency);
      }
      note(r, result.outcome, result.eventId, { state: result.state, accountId: result.accountId, duplicateOfEventId: result.duplicateOfEventId, ...(amountDiffers ? { amountDiffers: true } : {}) });
    } catch (error) {
      note(r, "failed", null, { error: error instanceof Error ? error.message.slice(0, 500) : "Unknown error" });
    }
  }
  for (let i = 0; i < outcomes.length; i += 500) await tx.insert(statementRowOutcome).values(outcomes.slice(i, i + 500));
  const [done] = await tx.insert(statementCommit).values({ organizationId, batchId: batch.id, committedByUserId: env.actor.userId, summary: counts }).returning();
  await env.audit({ action: "payments.statement_committed", subjectType: "payment_statement", subjectId: batch.id, after: counts });
  if (counts.failed > 0) {
    await raiseException(tx, organizationId, {
      type: "JOB_FAILURE",
      source: "payments",
      title: `Statement ${batch.fileName}: ${counts.failed} line(s) could not be recorded`,
      detail: "See the batch's per-line outcomes; fix the cause and enter those payments another way.",
      subject: { kind: "job", ref: batch.id },
      ownerUserId: env.actor.userId,
      dedupeKey: statementFailureKey(batch.id),
    });
  }
  return { summary: summaryOf(batch, done!.committedAt), replayed: false, counts };
}

export async function listStatements(tx: Transaction, scope: { kind: string }, limit = 50): Promise<BatchSummary[]> {
  requireFullScope(scope);
  const batches = await tx.select().from(statementBatch).orderBy(desc(statementBatch.createdAt)).limit(limit);
  const commits = new Map((await tx.select().from(statementCommit)).map((c) => [c.batchId, c.committedAt]));
  return batches.map((b) => summaryOf(b, commits.get(b.id) ?? null));
}

export async function statementDetail(tx: Transaction, scope: { kind: string }, batchId: string) {
  requireFullScope(scope);
  const { batch, commit, rows } = await loadBatch(tx, batchId);
  const outcomes = new Map((await tx.select().from(statementRowOutcome).where(eq(statementRowOutcome.batchId, batchId))).map((o) => [o.rowNumber, o]));
  return {
    summary: summaryOf(batch, commit?.committedAt ?? null),
    format: batch.format,
    rows: rows.map((r) => ({
      rowNumber: r.rowNumber,
      raw: r.raw,
      reference: r.reference,
      amount: r.amount,
      currency: r.currency,
      occurredAt: r.occurredAt,
      accountReference: r.accountReference,
      payerName: r.payerName,
      errors: r.errors,
      skipReason: r.skipReason,
      outcome: outcomes.get(r.rowNumber)?.outcome ?? null,
      paymentEventId: outcomes.get(r.rowNumber)?.paymentEventId ?? null,
      outcomeDetail: outcomes.get(r.rowNumber)?.detail ?? null,
    })),
  };
}
