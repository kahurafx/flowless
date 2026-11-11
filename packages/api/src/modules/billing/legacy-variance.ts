import type { Transaction } from "@flowless/db";
import { legacyVariance } from "@flowless/db/schema/billing";
import { TRPCError } from "@trpc/server";
import { eq, sql } from "drizzle-orm";
import type { UserActionEnv } from "../../kernel/action-env";
import { isReversed, legacyLedgerSummary, postImportedPair, reverseImportedPair } from "./legacy";
import { lockAccount, transactionKeyed } from "./post";
import { organizationCurrency } from "./usage";

/*
 * Legacy-variance lines (Q-06, Phase 8 M5). When an account's imported ledger (opening + invoices - payments +
 * adjustments) does not equal the legacy closing balance, the only way to close the difference is this explicit,
 * authorised line: one `legacy_variance` ledger transaction of exactly the difference (source `migration`, dated at
 * the cutover, receivable against `opening_clearing`) and a `legacy_variance` row saying who accepted it and why.
 * Nothing is updated; the line is undone only by a reversal transaction. The caller (Migration) owns the permission.
 */

export interface AcceptVarianceInput {
  /** A repeat with the same key returns the first acceptance. */
  idempotencyKey: string;
  accountId: string;
  reason: string;
  /** The difference (legacy closing less computed closing) the person saw; a changed ledger is a CONFLICT, never a silent re-posting. */
  expectedDifference: bigint;
}

export interface VarianceView {
  id: string;
  accountId: string;
  transactionId: string;
  amount: bigint;
  computedBefore: bigint;
  legacyClosing: bigint;
  cutoverDate: string;
  reason: string;
  acceptedByUserId: string;
  acceptedAt: Date;
  /** True once a reversal entry undid it. */
  reversed: boolean;
}

const refuse = (code: TRPCError["code"], message: string) => new TRPCError({ code, message });
const keyOf = (k: string) => `legacy_variance:${k}`;

export async function acceptLegacyVariance(env: UserActionEnv, input: AcceptVarianceInput): Promise<{ replayed: boolean; variance: VarianceView }> {
  const { tx } = env;
  const reason = input.reason.trim();
  if (!reason) throw refuse("BAD_REQUEST", "A reason is required to accept a legacy variance");
  await lockAccount(tx, input.accountId);
  const key = keyOf(input.idempotencyKey);
  if (await transactionKeyed(tx, key)) {
    const [row] = await varianceViews(tx, sql`v.account_id = ${input.accountId} and t.idempotency_key = ${key}`);
    if (!row) throw refuse("CONFLICT", "That idempotency key was used for a different request");
    return { replayed: true, variance: row };
  }
  const [summary] = await legacyLedgerSummary(tx, { accountIds: [input.accountId] });
  if (!summary || summary.legacyClosing === null || !summary.cutoverDate) {
    throw refuse("PRECONDITION_FAILED", "The account has no imported opening balance with a legacy closing balance, so there is nothing to compare; import the missing data instead");
  }
  const difference = summary.legacyClosing - summary.computedClosing;
  if (difference === 0n) throw refuse("PRECONDITION_FAILED", "The account already reconciles with the legacy closing balance; there is no variance to accept");
  if (difference !== input.expectedDifference) {
    throw refuse("CONFLICT", `The difference is now ${difference} (minor units), not the ${input.expectedDifference} that was reviewed; review the account again`);
  }
  const currency = await organizationCurrency(tx);
  const transactionId = await postImportedPair(tx, {
    organizationId: env.organizationId,
    accountId: input.accountId,
    currency,
    entryType: "legacy_variance",
    effectiveOn: summary.cutoverDate,
    key,
    description: `Accepted legacy variance at cutover ${summary.cutoverDate}: ${reason}`.slice(0, 500),
    amount: difference,
    counter: "opening_clearing",
    userId: env.actor.userId,
  });
  const [row] = await tx
    .insert(legacyVariance)
    .values({
      organizationId: env.organizationId,
      accountId: input.accountId,
      transactionId,
      currency,
      amount: difference,
      computedBefore: summary.computedClosing,
      legacyClosing: summary.legacyClosing,
      cutoverDate: summary.cutoverDate,
      reason,
      acceptedByUserId: env.actor.userId,
    })
    .returning({ id: legacyVariance.id });
  await env.audit({
    action: "billing.legacy_variance_accepted",
    subjectType: "account",
    subjectId: input.accountId,
    after: { varianceId: row!.id, amount: difference.toString(), computedBefore: summary.computedClosing.toString(), legacyClosing: summary.legacyClosing.toString(), reason },
  });
  const [view] = await varianceViews(tx, sql`v.id = ${row!.id}`);
  return { replayed: false, variance: view! };
}

/** The only way to undo an accepted variance: a reversal ledger entry (the original is never touched). Idempotent. */
export async function reverseLegacyVariance(env: UserActionEnv, input: { varianceId: string; reason: string }): Promise<{ replayed: boolean; variance: VarianceView }> {
  const { tx } = env;
  const reason = input.reason.trim();
  if (!reason) throw refuse("BAD_REQUEST", "A reason is required to reverse a legacy variance");
  const [row] = await tx.select().from(legacyVariance).where(eq(legacyVariance.id, input.varianceId));
  if (!row) throw refuse("NOT_FOUND", "Legacy variance not found");
  await lockAccount(tx, row.accountId);
  const replayed = await isReversed(tx, row.transactionId);
  if (!replayed) {
    await reverseImportedPair(tx, {
      organizationId: env.organizationId,
      transactionId: row.transactionId,
      key: `${keyOf(row.id)}:reversal`,
      on: row.cutoverDate,
      reason,
      userId: env.actor.userId,
    });
    await env.audit({ action: "billing.legacy_variance_reversed", subjectType: "account", subjectId: row.accountId, after: { varianceId: row.id, amount: row.amount.toString(), reason } });
  }
  const [view] = await varianceViews(tx, sql`v.id = ${row.id}`);
  return { replayed, variance: view! };
}

async function varianceViews(tx: Transaction, where: ReturnType<typeof sql>): Promise<VarianceView[]> {
  const rows = await tx.execute<{
    id: string;
    account_id: string;
    transaction_id: string;
    amount: string;
    computed_before: string;
    legacy_closing: string;
    cutover_date: string;
    reason: string;
    accepted_by_user_id: string;
    created_at: Date;
    reversed: boolean;
  }>(sql`
    select v.id, v.account_id, v.transaction_id, v.amount::text as amount, v.computed_before::text as computed_before, v.legacy_closing::text as legacy_closing,
           v.cutover_date::text as cutover_date, v.reason, v.accepted_by_user_id, v.created_at,
           exists (select 1 from billing.ledger_transaction r where r.organization_id = v.organization_id and r.reverses_transaction_id = v.transaction_id) as reversed
      from billing.legacy_variance v
      join billing.ledger_transaction t on t.organization_id = v.organization_id and t.id = v.transaction_id
     where ${where}
     order by v.created_at, v.id`);
  return rows.map((r) => ({
    id: r.id,
    accountId: r.account_id,
    transactionId: r.transaction_id,
    amount: BigInt(r.amount),
    computedBefore: BigInt(r.computed_before),
    legacyClosing: BigInt(r.legacy_closing),
    cutoverDate: r.cutover_date,
    reason: r.reason,
    acceptedByUserId: r.accepted_by_user_id,
    acceptedAt: new Date(r.created_at),
    reversed: r.reversed,
  }));
}

/** Published read: accepted variances (who, when, why, how much), newest last; reversed ones are marked, not hidden. */
export async function legacyVariances(tx: Transaction, filter: { accountIds?: readonly string[] } = {}): Promise<VarianceView[]> {
  const ids = filter.accountIds;
  if (ids && ids.length === 0) return [];
  return varianceViews(tx, ids ? sql`v.account_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})` : sql`true`);
}
