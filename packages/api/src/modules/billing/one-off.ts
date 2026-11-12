import { document } from "@flowless/db/schema/billing";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import type { ActionEnv } from "../../kernel/action-env";
import { chargesApplyingTo } from "../accounts";
import { chargeItemByCode, invoiceTypeIdByCode } from "../tariffs";
import { oneOffAmount, quantityMilli, type OneOffPricing } from "./one-off-pricing";
import { documentById, documentByKey, lockAccount, postDraft } from "./post";
import { voidDocument } from "./reversal";
import { announceIssued, dimensionsOf, organizationCurrency, todayOf } from "./usage";

/*
 * A one-off charge to an account (I-05): an invoice of one line citing a charge item, posted by another module's
 * automatic step (Inventory's material consumed on a job). It follows the same rules as every posting: the account
 * lock, an idempotency key (a repeat returns the first document), the C-04 status table (a charge type that does not
 * apply in the account's status is not an error: the answer is `not_applicable`), the charge item's citation
 * (T-04) and the append-only ledger. It is undone only by `reverseOneOffCharge`, a mirror reversal (B-11), never
 * an edit. There is no tax model in the platform yet: the line is the whole amount.
 */

/** Charge item types a one-off line may carry. Usage, recurring and the money-movement types have their own paths. */
export const ONE_OFF_CHARGE_TYPES = ["material", "labour", "fee"] as const;

export interface OneOffChargeInput {
  /** One document per key; a repeat returns it. */
  idempotencyKey: string;
  accountId: string;
  /** The Tariffs charge item the line cites. */
  chargeItemCode: string;
  /** The Tariffs invoice type code the invoice is numbered under. */
  invoiceTypeCode: string;
  /** A decimal with at most three places. */
  quantity: string;
  pricing: OneOffPricing;
  description: string;
  note?: string | undefined;
  servicePointId?: string | undefined;
  /** Where the charge came from, kept in the line's calculation (for example the movement and job). */
  source: Record<string, unknown>;
}

export type OneOffChargeResult =
  | { outcome: "posted"; replayed: boolean; documentId: string; number: string; total: bigint }
  | { outcome: "not_applicable"; code: "account_status" | "zero_amount"; message: string };

const refuse = (message: string, code: "PRECONDITION_FAILED" | "NOT_FOUND" | "BAD_REQUEST" | "CONFLICT" = "PRECONDITION_FAILED") => new TRPCError({ code, message });

export async function postOneOffCharge(env: ActionEnv, input: OneOffChargeInput): Promise<OneOffChargeResult> {
  const { tx, organizationId } = env;
  await lockAccount(tx, input.accountId);
  const earlier = await documentByKey(tx, input.idempotencyKey);
  if (earlier) {
    if (earlier.accountId !== input.accountId || earlier.kind !== "invoice") throw refuse("That idempotency key was used for a different request", "CONFLICT");
    return { outcome: "posted", replayed: true, documentId: earlier.id, number: earlier.number, total: earlier.total };
  }
  if (quantityMilli(input.quantity) === null) throw refuse("The quantity must be more than zero with at most three decimal places", "BAD_REQUEST");
  const status = await chargesApplyingTo(tx, input.accountId);
  if (!status) throw refuse("Account not found", "NOT_FOUND");
  const today = await todayOf(tx);
  const found = await chargeItemByCode(tx, organizationId, input.chargeItemCode, today);
  if (!found) throw refuse(`There is no charge item ${input.chargeItemCode}`);
  const { item } = found;
  if (!item.active) throw refuse(`Charge item ${item.code} is not active`);
  if (!(ONE_OFF_CHARGE_TYPES as readonly string[]).includes(item.type)) throw refuse(`Charge item ${item.code} is a ${item.type} charge and cannot be billed as a one-off`);
  if (!status.chargeTypes.includes(item.type)) {
    return { outcome: "not_applicable", code: "account_status", message: `Account ${status.number} (${status.commercialStatus}, ${status.serviceStatus}) takes no ${item.type} charges` };
  }
  if (input.pricing.kind === "charge_item_price" && !found.amount) throw refuse(`Charge item ${item.code} has no amount in force`);
  const amount = oneOffAmount(input.quantity, input.pricing, found.amount?.amount ?? null);
  if (amount === null) throw refuse("The charge cannot be priced");
  if (amount < 0n) throw refuse("A charge cannot be negative", "BAD_REQUEST");
  if (amount === 0n) return { outcome: "not_applicable", code: "zero_amount", message: "The charge works out to nothing" };
  const invoiceTypeId = await invoiceTypeIdByCode(tx, organizationId, input.invoiceTypeCode);
  if (!invoiceTypeId) throw refuse(`There is no invoice type ${input.invoiceTypeCode}`);

  const posted = await postDraft(env, {
    kind: "invoice",
    entryType: "charge",
    invoiceTypeId,
    accountId: input.accountId,
    customerId: status.customerId,
    currency: await organizationCurrency(tx),
    lines: [
      {
        // The database requires a "charge" line to cite a catalog amount (T-04). A price the caller set (a sale price, cost plus)
        // on an item whose charge item has no amount in force is an "adjustment" line that still cites the charge item.
        lineType: found.amount ? "charge" : "adjustment",
        description: input.description,
        quantity: input.quantity,
        unitRate: input.pricing.kind === "total" ? null : input.pricing.kind === "unit_price" ? input.pricing.unitPrice : (found.amount?.amount ?? null),
        amount,
        chargeItemId: item.id,
        chargeItemAmountId: found.amount?.id ?? null,
        chargeType: item.type,
        calculation: { oneOff: true, pricing: input.pricing.kind, ...input.source },
      },
    ],
    issuedOn: today,
    note: input.note ?? null,
    idempotencyKey: input.idempotencyKey,
    dimensions: dimensionsOf({ servicePointId: input.servicePointId, categoryId: status.categoryId ?? undefined }),
  });
  await announceIssued(env, posted);
  return { outcome: "posted", replayed: false, documentId: posted.document.id, number: posted.document.number, total: posted.document.total };
}

export interface ReverseOneOffInput {
  /** The document `postOneOffCharge` returned. */
  documentId: string;
  /** One reversal per key. */
  idempotencyKey: string;
  reason: string;
}

/** Voids a one-off charge: a mirror reversal that returns the balance. Already voided (by anyone) is a replay, not an error. */
export async function reverseOneOffCharge(env: ActionEnv, input: ReverseOneOffInput): Promise<{ replayed: boolean; reversalDocumentId: string }> {
  const original = await documentById(env.tx, input.documentId);
  await lockAccount(env.tx, original.accountId);
  const [already] = await env.tx.select({ id: document.id }).from(document).where(eq(document.reversesDocumentId, original.id));
  if (already) return { replayed: true, reversalDocumentId: already.id };
  const result = await voidDocument(env, { idempotencyKey: input.idempotencyKey, documentId: input.documentId, reason: input.reason });
  return { replayed: result.replayed, reversalDocumentId: result.reversal.id };
}
