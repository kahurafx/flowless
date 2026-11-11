import type { Transaction } from "@flowless/db";
import { ledgerEntry, ledgerTransaction, paymentAllocation, type PaymentAllocationKind } from "@flowless/db/schema/billing";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { readSetting } from "../../kernel/config-store";
import { explicitAllocation, paymentPolicySetting, planAllocation, type PlannedAllocation } from "./allocation";
import { openDocuments } from "./open-items";
import { lockAccount, transactionKeyed } from "./post";
import { accountBalance } from "./reads";
import { organizationCurrency, todayOf } from "./usage";

/*
 * Billing's published way to post a payment (P-04, B-17, NF-22). Payments (Phase 6) calls it
 * with the raw payment event's id; Billing never reads Payments' tables. A payment is one
 * sealed `payment` ledger transaction (cash clearing debited, the receivable credited) plus
 * append-only allocation rows saying which documents it settled. Both calls are idempotent by
 * the payment event id; a reversal is the mirror entry and mirror allocations, nothing is
 * updated. Money is bigint minor units. Calling Accounts' `recheckActivation` and
 * `recordApplicationPaid` is the caller's job (Payments), not Billing's.
 */

export interface PostPaymentInput {
  accountId: string;
  amount: bigint;
  currency: string;
  /** The raw payment event's id: the idempotency key. */
  paymentEventId: string;
  /** The date the payment counts for (YYYY-MM-DD). */
  receivedOn: string;
  reference: string;
  channel?: string | null;
  /** Settle exactly these documents; the rest is held as customer credit. Default: the policy (oldest first, arrears, credit). */
  allocations?: readonly { documentId: string; amount: bigint }[];
  actorUserId?: string | null;
  /** `migration` for a payment the importer brings in with its original date (Q-05). Default `live`. */
  source?: "live" | "migration";
}

export interface AllocationView {
  id: string;
  kind: PaymentAllocationKind;
  documentId: string | null;
  amount: bigint;
}

export interface PostedPayment {
  transactionId: string;
  accountId: string;
  amount: bigint;
  currency: string;
  replayed: boolean;
  allocations: AllocationView[];
}

const paymentKey = (eventId: string) => `payment:${eventId}`;
const reversalKey = (eventId: string) => `payment:${eventId}:reversal`;

async function allocationsOf(tx: Transaction, transactionId: string): Promise<AllocationView[]> {
  const rows = await tx
    .select({ id: paymentAllocation.id, kind: paymentAllocation.kind, documentId: paymentAllocation.documentId, amount: paymentAllocation.amount })
    .from(paymentAllocation)
    .where(and(eq(paymentAllocation.transactionId, transactionId), isNull(paymentAllocation.reversesAllocationId)))
    .orderBy(asc(paymentAllocation.createdAt), asc(paymentAllocation.id));
  return rows;
}

async function receivableEntry(tx: Transaction, transactionId: string) {
  const [row] = await tx
    .select({ accountId: ledgerEntry.accountId, amount: ledgerEntry.amount, currency: ledgerEntry.currency })
    .from(ledgerEntry)
    .where(and(eq(ledgerEntry.transactionId, transactionId), eq(ledgerEntry.ledgerAccount, "receivable")));
  if (!row) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Payment has no receivable entry" });
  return row;
}

export async function postPayment(tx: Transaction, organizationId: string, input: PostPaymentInput): Promise<PostedPayment> {
  if (input.amount <= 0n) throw new TRPCError({ code: "BAD_REQUEST", message: "A payment amount must be positive" });
  await lockAccount(tx, input.accountId);

  const existing = await transactionKeyed(tx, paymentKey(input.paymentEventId));
  if (existing) {
    const entry = await receivableEntry(tx, existing);
    if (entry.accountId !== input.accountId || entry.amount !== input.amount || entry.currency !== input.currency) {
      throw new TRPCError({ code: "CONFLICT", message: "That payment event was already posted with different details" });
    }
    return { transactionId: existing, accountId: input.accountId, amount: input.amount, currency: input.currency, replayed: true, allocations: await allocationsOf(tx, existing) };
  }

  const currency = await organizationCurrency(tx);
  if (input.currency !== currency) throw new TRPCError({ code: "BAD_REQUEST", message: `Payment currency ${input.currency} is not the organization's ${currency}` });

  const items = await openDocuments(tx, input.accountId);
  let plan: PlannedAllocation[];
  try {
    if (input.allocations) {
      plan = explicitAllocation({ amount: input.amount, items, explicit: input.allocations });
    } else {
      const balance = (await accountBalance(tx, input.accountId)).balance;
      const documented = items.reduce((s, i) => s + i.open, 0n);
      const arrears = balance > documented ? balance - documented : 0n;
      const order = (await readSetting(tx, paymentPolicySetting)).value.allocationOrder;
      plan = planAllocation({ amount: input.amount, items, arrears, order });
    }
  } catch (err) {
    throw new TRPCError({ code: "BAD_REQUEST", message: err instanceof Error ? err.message : "Invalid allocation" });
  }

  const [header] = await tx
    .insert(ledgerTransaction)
    .values({
      organizationId,
      entryType: "payment",
      currency,
      entryCount: 2,
      effectiveOn: input.receivedOn,
      sourceRef: input.paymentEventId,
      source: input.source ?? "live",
      idempotencyKey: paymentKey(input.paymentEventId),
      description: `Payment ${input.reference}`,
      createdByUserId: input.actorUserId ?? null,
    })
    .returning({ id: ledgerTransaction.id });
  const base = { organizationId, transactionId: header!.id, currency, amount: input.amount, accountId: input.accountId, paymentChannel: input.channel ?? null };
  await tx.insert(ledgerEntry).values([
    { ...base, lineNo: 0, side: "debit", ledgerAccount: "cash_clearing" },
    { ...base, lineNo: 1, side: "credit", ledgerAccount: "receivable" },
  ]);
  const allocations = await tx
    .insert(paymentAllocation)
    .values(plan.map((p) => ({ organizationId, paymentEventId: input.paymentEventId, transactionId: header!.id, accountId: input.accountId, kind: p.kind, documentId: p.documentId, currency, amount: p.amount })))
    .returning({ id: paymentAllocation.id, kind: paymentAllocation.kind, documentId: paymentAllocation.documentId, amount: paymentAllocation.amount });
  return { transactionId: header!.id, accountId: input.accountId, amount: input.amount, currency, replayed: false, allocations };
}

export interface ReversePaymentInput {
  paymentEventId: string;
  reason: string;
  /** The date the reversal counts for; default today in the organization's time zone. */
  reversedOn?: string;
  actorUserId?: string | null;
}

export interface ReversedPayment {
  transactionId: string;
  reversesTransactionId: string;
  accountId: string;
  amount: bigint;
  replayed: boolean;
}

export async function reversePayment(tx: Transaction, organizationId: string, input: ReversePaymentInput): Promise<ReversedPayment> {
  if (input.reason.trim().length === 0) throw new TRPCError({ code: "BAD_REQUEST", message: "A reversal needs a reason" });
  const original = await transactionKeyed(tx, paymentKey(input.paymentEventId));
  if (!original) throw new TRPCError({ code: "NOT_FOUND", message: "No payment was posted for that event" });
  const receivable = await receivableEntry(tx, original);
  await lockAccount(tx, receivable.accountId);

  const done = await transactionKeyed(tx, reversalKey(input.paymentEventId));
  if (done) return { transactionId: done, reversesTransactionId: original, accountId: receivable.accountId, amount: receivable.amount, replayed: true };

  const [header] = await tx
    .insert(ledgerTransaction)
    .values({
      organizationId,
      entryType: "reversal",
      currency: receivable.currency,
      entryCount: 2,
      effectiveOn: input.reversedOn ?? (await todayOf(tx)),
      reversesTransactionId: original,
      sourceRef: input.paymentEventId,
      idempotencyKey: reversalKey(input.paymentEventId),
      description: `Payment reversed: ${input.reason.trim()}`,
      createdByUserId: input.actorUserId ?? null,
    })
    .returning({ id: ledgerTransaction.id });
  const entries = await tx.select().from(ledgerEntry).where(eq(ledgerEntry.transactionId, original)).orderBy(asc(ledgerEntry.lineNo));
  await tx.insert(ledgerEntry).values(
    entries.map((e) => ({
      organizationId,
      transactionId: header!.id,
      lineNo: e.lineNo,
      currency: e.currency,
      side: e.side === "debit" ? ("credit" as const) : ("debit" as const),
      amount: e.amount,
      ledgerAccount: e.ledgerAccount,
      accountId: e.accountId,
      servicePointId: e.servicePointId,
      schemeId: e.schemeId,
      zoneId: e.zoneId,
      categoryId: e.categoryId,
      paymentChannel: e.paymentChannel,
    })),
  );
  const originals = await tx
    .select()
    .from(paymentAllocation)
    .where(and(eq(paymentAllocation.transactionId, original), isNull(paymentAllocation.reversesAllocationId)));
  if (originals.length > 0) {
    await tx.insert(paymentAllocation).values(
      originals.map((a) => ({
        organizationId,
        paymentEventId: a.paymentEventId,
        transactionId: header!.id,
        accountId: a.accountId,
        kind: a.kind,
        documentId: a.documentId,
        currency: a.currency,
        amount: a.amount,
        reversesAllocationId: a.id,
      })),
    );
  }
  return { transactionId: header!.id, reversesTransactionId: original, accountId: receivable.accountId, amount: receivable.amount, replayed: false };
}

/** One posted payment as the ledger holds it (P-08 reads it to reconcile; derived from ledger entries, nothing stored). */
export interface PaymentPosting {
  paymentEventId: string;
  transactionId: string;
  accountId: string;
  amount: bigint;
  currency: string;
  /** YYYY-MM-DD the payment counts for. */
  effectiveOn: string;
  /** A mirror reversal entry exists. */
  reversed: boolean;
}

/**
 * Payment postings, by the day they count for and/or by payment event id (either or both;
 * with both, a posting matching either is returned). Read-only, from `payment` ledger
 * transactions and their receivable entry; the reversal is the transaction that reverses it.
 */
export async function paymentPostings(tx: Transaction, filter: { effectiveOn?: string; paymentEventIds?: readonly string[] }): Promise<PaymentPosting[]> {
  const ids = filter.paymentEventIds ?? [];
  if (!filter.effectiveOn && ids.length === 0) return [];
  const reversal = alias(ledgerTransaction, "reversal");
  const rows: PaymentPosting[] = [];
  const base = () =>
    tx
      .select({
        paymentEventId: ledgerTransaction.sourceRef,
        transactionId: ledgerTransaction.id,
        accountId: ledgerEntry.accountId,
        amount: ledgerEntry.amount,
        currency: ledgerEntry.currency,
        effectiveOn: ledgerTransaction.effectiveOn,
        reversalId: reversal.id,
      })
      .from(ledgerTransaction)
      .innerJoin(ledgerEntry, and(eq(ledgerEntry.organizationId, ledgerTransaction.organizationId), eq(ledgerEntry.transactionId, ledgerTransaction.id), eq(ledgerEntry.ledgerAccount, "receivable")))
      .leftJoin(reversal, and(eq(reversal.organizationId, ledgerTransaction.organizationId), eq(reversal.reversesTransactionId, ledgerTransaction.id)));
  const wheres = [];
  if (filter.effectiveOn) wheres.push(and(eq(ledgerTransaction.entryType, "payment"), sql`${ledgerTransaction.effectiveOn} = ${filter.effectiveOn}::date`));
  for (let i = 0; i < ids.length; i += 1000) wheres.push(and(eq(ledgerTransaction.entryType, "payment"), inArray(ledgerTransaction.sourceRef, ids.slice(i, i + 1000) as string[])));
  const seen = new Set<string>();
  for (const where of wheres) {
    for (const r of await base().where(where)) {
      if (!r.paymentEventId || seen.has(r.transactionId)) continue;
      seen.add(r.transactionId);
      rows.push({ paymentEventId: r.paymentEventId, transactionId: r.transactionId, accountId: r.accountId!, amount: r.amount, currency: r.currency, effectiveOn: String(r.effectiveOn), reversed: r.reversalId !== null });
    }
  }
  return rows;
}
