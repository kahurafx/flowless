import type { Transaction } from "@flowless/db";
import { document } from "@flowless/db/schema/billing";
import { TRPCError } from "@trpc/server";
import { asc, like, sql } from "drizzle-orm";
import type { ActionEnv } from "../../kernel/action-env";
import { approvalOutcome } from "../../kernel/approval-store";
import { invoiceTypeIdByCode } from "../tariffs";
import { documentIssued } from "./events";
import { openDocumentsSql } from "./open-items";
import { lockAccount, postDraft } from "./post";
import { documentFacts } from "./present";
import { organizationCurrency, todayOf } from "./usage";
import { planPenaltyWaiver, planWriteOff, waivable, type OpenItem, type Share } from "./write-off-plan";

/*
 * Write-off and penalty waiver as typed credits (D-05), a published step for Collections. Nothing posted is edited:
 * each posting is a credit note (one per cited document, then one for the part no document explains) with its
 * balanced ledger transaction. A write-off is a `write_off` ledger transaction against `write_off_expense`; a penalty
 * waiver is a `credit` against revenue whose lines carry the `penalty` charge type, and it reaches penalty charges
 * only. The caller names the approval (K-05) that allowed it: of the kind the caller expects, approved, covering
 * the amount. One idempotency key per request; a repeat returns the first postings.
 */

export const WRITE_OFF_POSTING_KINDS = ["write_off", "penalty_waiver"] as const;
export type WriteOffPostingKind = (typeof WRITE_OFF_POSTING_KINDS)[number];

export interface WriteOffPosition {
  /** Receivable balance, positive when the customer owes. */
  balance: bigint;
  /** What a penalty waiver can reach now. */
  waivablePenalty: bigint;
}

interface ItemRow extends OpenItem {
  invoiceTypeId: string;
  zoneId: string | null;
  categoryId: string | null;
  schemeId: string | null;
  servicePointId: string | null;
}

/** The account's open documents, oldest first, with the penalty charges still standing on each (derived, nothing stored). */
async function openItems(tx: Transaction, accountId: string): Promise<ItemRow[]> {
  const rows = await tx.execute<{
    document_id: string;
    open: string;
    penalty: string;
    invoice_type_id: string;
    zone_id: string | null;
    category_id: string | null;
    scheme_id: string | null;
    service_point_id: string | null;
  }>(sql`
    select od.document_id, od.open::text as open, d.invoice_type_id,
           r.zone_id, r.category_id, r.scheme_id, r.service_point_id,
           (coalesce((select sum(l.amount) from billing.document_line l where l.document_id = od.document_id and l.charge_type = 'penalty'), 0)
            + coalesce((select sum(l.amount) from billing.document_line l join billing.document n on n.id = l.document_id
                         where n.related_document_id = od.document_id and n.kind = 'credit_note' and l.charge_type = 'penalty'
                           and not exists (select 1 from billing.document x where x.reverses_document_id = n.id)), 0))::text as penalty
      from ${openDocumentsSql(null, accountId)}
      join billing.document d on d.id = od.document_id
      left join lateral (
        select e.zone_id, e.category_id, e.scheme_id, e.service_point_id from billing.ledger_entry e
         where e.document_id = od.document_id and e.ledger_account = 'receivable' limit 1) r on true
     where od.open > 0
     order by od.issued_on, od.created_at, od.document_id`);
  return rows.map((r) => ({
    documentId: r.document_id,
    open: BigInt(r.open),
    penalty: BigInt(r.penalty),
    invoiceTypeId: r.invoice_type_id,
    zoneId: r.zone_id,
    categoryId: r.category_id,
    schemeId: r.scheme_id,
    servicePointId: r.service_point_id,
  }));
}

async function balanceOf(tx: Transaction, accountId: string): Promise<bigint> {
  const rows = await tx.execute<{ balance: string }>(sql`
    select coalesce(sum(case e.side when 'debit' then e.amount else -e.amount end), 0)::text as balance
      from billing.ledger_entry e where e.account_id = ${accountId} and e.ledger_account = 'receivable'`);
  return BigInt(rows[0]?.balance ?? "0");
}

/** What a write-off or a waiver can reach on this account now (published read; Collections checks a request against it). */
export async function writeOffPosition(tx: Transaction, accountId: string): Promise<WriteOffPosition> {
  const balance = await balanceOf(tx, accountId);
  const items = await openItems(tx, accountId);
  return { balance, waivablePenalty: waivable(items, balance) };
}

export interface WriteOffInput {
  /** One posting per key; a repeat returns it. */
  idempotencyKey: string;
  accountId: string;
  kind: WriteOffPostingKind;
  /** Up to this much is posted: never more than the balance owing (write-off) or the penalty charges standing (waiver). */
  amount: bigint;
  /** The approved K-05 request that allows this, of `approvalKind`, covering `amount`. */
  approvalId: string;
  approvalKind: string;
  reasonCode: string;
  reason: string;
  /** Tariffs invoice type for the credit note that cites no document; else the account's newest document's. */
  invoiceTypeCode?: string | undefined;
  /** Where it came from, kept in the line's working (request id, task). */
  source: Record<string, unknown>;
}

export type WriteOffResult =
  | { outcome: "posted"; replayed: boolean; documentIds: string[]; posted: bigint; requested: bigint }
  | { outcome: "nothing_owing"; message: string };

const refuse = (message: string, code: "PRECONDITION_FAILED" | "CONFLICT" | "NOT_FOUND" | "BAD_REQUEST" = "PRECONDITION_FAILED") => new TRPCError({ code, message });

export async function postWriteOff(env: ActionEnv, input: WriteOffInput): Promise<WriteOffResult> {
  const { tx } = env;
  if (input.amount <= 0n) throw refuse("The amount must be more than zero", "BAD_REQUEST");
  await lockAccount(tx, input.accountId);
  const earlier = await tx.select().from(document).where(like(document.idempotencyKey, `${input.idempotencyKey}:%`)).orderBy(asc(document.idempotencyKey));
  if (earlier.length) {
    if (earlier.some((d) => d.accountId !== input.accountId || d.kind !== "credit_note")) throw refuse("That key was used for a different request", "CONFLICT");
    return { outcome: "posted", replayed: true, documentIds: earlier.map((d) => d.id), posted: -earlier.reduce((s, d) => s + d.total, 0n), requested: input.amount };
  }

  const approval = await approvalOutcome(tx, input.approvalId);
  if (!approval || approval.kind !== input.approvalKind) throw refuse("There is no such approval", "NOT_FOUND");
  if (approval.status !== "approved") throw refuse(`The approval is ${approval.status}; a posting needs an approved request`);
  if (approval.amount === null || approval.amount < input.amount) throw refuse("The approval does not cover this amount");

  const balance = await balanceOf(tx, input.accountId);
  const items = await openItems(tx, input.accountId);
  const shares: Share[] = input.kind === "write_off" ? planWriteOff(items, balance, input.amount) : planPenaltyWaiver(items, balance, input.amount);
  if (shares.length === 0) {
    return { outcome: "nothing_owing", message: input.kind === "write_off" ? "The account owes nothing now" : "There are no penalty charges left to waive" };
  }

  const byId = new Map(items.map((i) => [i.documentId, i]));
  const currency = await organizationCurrency(tx);
  const issuedOn = await todayOf(tx);
  const fallbackType = shares.some((s) => s.documentId === null) ? await looseInvoiceType(env, input) : null;
  const label = input.kind === "write_off" ? "Write-off" : "Penalty waived";
  const ids: string[] = [];
  let posted = 0n;
  for (const [index, share] of shares.entries()) {
    const item = share.documentId ? byId.get(share.documentId) : undefined;
    const result = await postDraft(env, {
      kind: "credit_note",
      entryType: input.kind === "write_off" ? "write_off" : "credit",
      counterAccount: input.kind === "write_off" ? "write_off_expense" : "revenue",
      invoiceTypeId: item?.invoiceTypeId ?? fallbackType!,
      accountId: input.accountId,
      currency,
      lines: [
        {
          lineType: "adjustment",
          description: `${label}: ${input.reasonCode}`,
          amount: -share.amount,
          chargeType: input.kind === "write_off" ? "adjustment" : "penalty",
          calculation: { code: null, [input.kind]: true, reasonCode: input.reasonCode, ...input.source },
        },
      ],
      issuedOn,
      relatedDocumentId: share.documentId,
      note: input.reason,
      idempotencyKey: `${input.idempotencyKey}:${index}`,
      dimensions: { zoneId: item?.zoneId ?? null, categoryId: item?.categoryId ?? null, schemeId: item?.schemeId ?? null, servicePointId: item?.servicePointId ?? null },
    });
    ids.push(result.document.id);
    posted += share.amount;
    await env.audit({
      action: `billing.${input.kind}_posted`,
      subjectType: "document",
      subjectId: result.document.id,
      after: { number: result.document.number, accountId: input.accountId, total: result.document.total.toString(), related: share.documentId, approvalId: input.approvalId, reasonCode: input.reasonCode },
      reason: input.reason,
    });
    await env.publish(documentIssued, { ...documentFacts(result.document, env.actor.userId), kind: "credit_note", relatedDocumentId: share.documentId, replacesDocumentId: null });
  }
  return { outcome: "posted", replayed: false, documentIds: ids, posted, requested: input.amount };
}

/** The invoice type for a credit note that cites no document. */
async function looseInvoiceType(env: ActionEnv, input: WriteOffInput): Promise<string> {
  if (input.invoiceTypeCode) {
    const id = await invoiceTypeIdByCode(env.tx, env.organizationId, input.invoiceTypeCode);
    if (!id) throw refuse(`There is no invoice type ${input.invoiceTypeCode}`);
    return id;
  }
  const [row] = await env.tx.select({ id: document.invoiceTypeId }).from(document).where(sql`${document.accountId} = ${input.accountId}`).orderBy(sql`${document.createdAt} desc`).limit(1);
  if (!row) throw refuse("The account has no document to take an invoice type from: name one for write-offs");
  return row.id;
}
