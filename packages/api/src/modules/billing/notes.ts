import type { Transaction } from "@flowless/db";
import { document } from "@flowless/db/schema/billing";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv, UserActionEnv } from "../../kernel/action-env";
import { approvalOutcome } from "../../kernel/approval-store";
import { ADJUSTMENT_APPROVAL_KIND } from "./approvals";
import { sumLines, type DraftLine } from "./mapping";
import { documentById, documentByKey, linesOf, lockAccount, postDraft } from "./post";
import { announceNote } from "./notes-announce";
import { chargesApplyingTo } from "../accounts";
import { invoiceTypeIdByCode } from "../tariffs";
import { dimensionsOf, organizationCurrency, presentPosted, todayOf } from "./usage";

/*
 * Credit and debit notes (B-11, B-14). A note is its own document that cites the document it
 * corrects (optional for a stand-alone credit), posts a balanced ledger transaction and never
 * changes anything already posted. It needs an approved K-05 request (`adjustments.request`)
 * for the same account and amount, used once: the idempotency key is derived from the approval.
 */

export const NOTE_KINDS = ["credit_note", "debit_note"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

const Money = z.bigint().positive().max(10n ** 15n);

export const noteLineSchema = z.object({
  description: z.string().trim().min(1).max(300),
  /** The line's size, always positive: the note's kind says which way it moves the balance. */
  amount: Money,
  serviceFrom: z.iso.date().optional(),
  serviceTo: z.iso.date().optional(),
});

export const noteInputSchema = z.object({
  approvalId: z.uuid(),
  accountId: z.uuid(),
  customerId: z.uuid().optional(),
  invoiceTypeId: z.uuid(),
  relatedDocumentId: z.uuid().optional(),
  lines: z.array(noteLineSchema).min(1).max(50),
  note: z.string().trim().min(1, "Say why").max(2000),
  servicePointId: z.uuid().optional(),
  schemeId: z.uuid().optional(),
  zoneId: z.uuid().optional(),
  categoryId: z.uuid().optional(),
  dueOn: z.iso.date().optional(),
});
export type NoteInput = z.infer<typeof noteInputSchema>;

/** The approval subject for a request: ties it to a kind and account. */
export const adjustmentSubject = (kind: NoteKind, accountId: string, id: string) => `${kind}:${accountId}:${id}`;

const refuse = (message: string, code: "PRECONDITION_FAILED" | "BAD_REQUEST" | "CONFLICT" | "NOT_FOUND" = "PRECONDITION_FAILED") => new TRPCError({ code, message });

/** A credit may not take a related document below zero: its total plus live notes against it stays at or above nothing. */
async function assertRelated(tx: Transaction, kind: NoteKind, input: { accountId: string; relatedDocumentId?: string | undefined }, total: bigint) {
  if (!input.relatedDocumentId) return;
  const related = await documentById(tx, input.relatedDocumentId);
  if (related.accountId !== input.accountId) throw refuse("The related document belongs to another account");
  if (!["invoice", "debit_note"].includes(related.kind)) throw refuse("A note can only correct an invoice or a debit note");
  const notes = await tx.select().from(document).where(and(eq(document.relatedDocumentId, related.id), ne(document.kind, "reversal")));
  const reversed = notes.length
    ? new Set((await tx.select({ of: document.reversesDocumentId }).from(document).where(inArray(document.reversesDocumentId, notes.map((n) => n.id)))).map((r) => r.of))
    : new Set<string | null>();
  const [voided] = await tx.select({ id: document.id }).from(document).where(eq(document.reversesDocumentId, related.id));
  if (voided) throw refuse("The related document is voided");
  const net = related.total + notes.filter((n) => !reversed.has(n.id)).reduce((s, n) => s + n.total, 0n);
  if (kind === "credit_note" && net + total < 0n) throw refuse("The credit is more than is left on the related document");
}

export async function issueNote(env: UserActionEnv, kind: NoteKind, input: NoteInput) {
  const key = `note:${input.approvalId}`;
  await lockAccount(env.tx, input.accountId);
  const earlier = await documentByKey(env.tx, key);
  if (earlier) {
    if (earlier.accountId !== input.accountId || earlier.kind !== kind) throw refuse("That approval was used for a different note", "CONFLICT");
    return { replayed: true, document: await presentPosted(env.tx, earlier) };
  }
  const sign = kind === "credit_note" ? -1n : 1n;
  const lines: DraftLine[] = input.lines.map((l) => ({
    lineType: "adjustment",
    description: l.description,
    amount: sign * l.amount,
    serviceFrom: l.serviceFrom && l.serviceTo ? l.serviceFrom : null,
    serviceTo: l.serviceFrom && l.serviceTo ? l.serviceTo : null,
    chargeType: "adjustment",
    calculation: { code: null },
  }));
  const total = sumLines(lines);

  const approval = await approvalOutcome(env.tx, input.approvalId);
  if (!approval || approval.kind !== ADJUSTMENT_APPROVAL_KIND) throw refuse("There is no such approval for a credit or debit note", "NOT_FOUND");
  if (!approval.subjectRef.startsWith(`${kind}:${input.accountId}:`)) throw refuse("This approval is for another account or kind of note");
  if (approval.status !== "approved") throw refuse(`The approval is ${approval.status}; a note needs an approved request`);
  if (approval.amount !== (total < 0n ? -total : total)) throw refuse("The note's total differs from the amount that was approved");
  await assertRelated(env.tx, kind, input, total);

  const posted = await postDraft(env, {
    kind,
    entryType: kind === "credit_note" ? "credit" : "adjustment",
    invoiceTypeId: input.invoiceTypeId,
    accountId: input.accountId,
    customerId: input.customerId ?? null,
    currency: await organizationCurrency(env.tx),
    lines,
    issuedOn: await todayOf(env.tx),
    dueOn: kind === "debit_note" ? (input.dueOn ?? null) : null,
    relatedDocumentId: input.relatedDocumentId ?? null,
    note: input.note,
    idempotencyKey: key,
    dimensions: dimensionsOf(input),
  });
  await announceNote(env, posted, approval.id, approval.reasonCode);
  return { replayed: false, document: await presentPosted(env.tx, posted.document) };
}

export interface ApprovedCreditInput {
  /** One credit per key; a repeat returns the first document. Derive it from the approval. */
  idempotencyKey: string;
  accountId: string;
  /** The approved K-05 request that allows this credit: its kind, subject and exact amount are checked. */
  approvalId: string;
  approvalKind: string;
  approvalSubject: string;
  /** A positive amount in minor units. */
  amount: bigint;
  /** The bill the credit corrects (checked: same account, an invoice or debit note, not voided, not credited below zero). */
  relatedDocumentId?: string | undefined;
  /** The Tariffs invoice type the credit note is numbered under; by default the related bill's. */
  invoiceTypeCode?: string | undefined;
  description: string;
  note: string;
}

export type ApprovedCreditResult = { documentId: string; number: string; total: bigint; replayed: boolean };

/**
 * A credit note another module has had approved under its own K-05 kind (a dispute rebate, D-04). The same posting path
 * as `issueNote` (account lock, balanced ledger transaction, append-only), for the system as well as a person; Billing
 * does not know the caller, only that the approval is for this account, subject and exact amount.
 */
export async function postApprovedCredit(env: ActionEnv, input: ApprovedCreditInput): Promise<ApprovedCreditResult> {
  const { tx } = env;
  await lockAccount(tx, input.accountId);
  const earlier = await documentByKey(tx, input.idempotencyKey);
  if (earlier) {
    if (earlier.accountId !== input.accountId || earlier.kind !== "credit_note") throw refuse("That idempotency key was used for a different request", "CONFLICT");
    return { documentId: earlier.id, number: earlier.number, total: earlier.total, replayed: true };
  }
  if (input.amount <= 0n || input.amount > 10n ** 15n) throw refuse("The credit must be more than zero", "BAD_REQUEST");
  const approval = await approvalOutcome(tx, input.approvalId);
  if (!approval || approval.kind !== input.approvalKind) throw refuse("There is no such approval for this credit", "NOT_FOUND");
  if (approval.subjectRef !== input.approvalSubject) throw refuse("This approval is for another subject");
  if (approval.status !== "approved") throw refuse(`The approval is ${approval.status}; a credit needs an approved request`);
  if (approval.amount !== input.amount) throw refuse("The credit differs from the amount that was approved");
  await assertRelated(tx, "credit_note", input, -input.amount);
  const status = await chargesApplyingTo(tx, input.accountId);
  if (!status) throw refuse("Account not found", "NOT_FOUND");
  const invoiceTypeId = input.invoiceTypeCode
    ? await invoiceTypeIdByCode(tx, env.organizationId, input.invoiceTypeCode)
    : input.relatedDocumentId
      ? (await documentById(tx, input.relatedDocumentId)).invoiceTypeId
      : null;
  if (!invoiceTypeId) throw refuse(input.invoiceTypeCode ? `There is no invoice type ${input.invoiceTypeCode}` : "Name an invoice type or the bill the credit corrects");
  const posted = await postDraft(env, {
    kind: "credit_note",
    entryType: "credit",
    invoiceTypeId,
    accountId: input.accountId,
    customerId: status.customerId,
    currency: await organizationCurrency(tx),
    lines: [{ lineType: "adjustment", description: input.description, amount: -input.amount, serviceFrom: null, serviceTo: null, chargeType: "adjustment", calculation: { code: null, approvalKind: input.approvalKind } }],
    issuedOn: await todayOf(tx),
    dueOn: null,
    relatedDocumentId: input.relatedDocumentId ?? null,
    note: input.note,
    idempotencyKey: input.idempotencyKey,
    dimensions: dimensionsOf({ categoryId: status.categoryId ?? undefined }),
  });
  await announceNote(env, posted, approval.id, approval.reasonCode);
  return { documentId: posted.document.id, number: posted.document.number, total: posted.document.total, replayed: false };
}

export interface BillFacts {
  id: string;
  accountId: string;
  number: string;
  kind: string;
  total: bigint;
  periodFrom: string | null;
  periodTo: string | null;
  /** Reversed (voided) by a mirror document. */
  voided: boolean;
  lines: { position: number; description: string; amount: bigint; lineType: string }[];
}

/** Published read for a rebate basis: a bill (an invoice or debit note) with its lines, or null. */
export async function billFacts(tx: Transaction, id: string): Promise<BillFacts | null> {
  const [d] = await tx.select().from(document).where(eq(document.id, id));
  if (!d) return null;
  const [reversed] = await tx.select({ id: document.id }).from(document).where(eq(document.reversesDocumentId, id));
  const lines = await linesOf(tx, id);
  return { id: d.id, accountId: d.accountId, number: d.number, kind: d.kind, total: d.total, periodFrom: d.periodFrom, periodTo: d.periodTo, voided: !!reversed, lines: lines.map((l) => ({ position: l.position, description: l.description, amount: l.amount, lineType: l.lineType })) };
}
