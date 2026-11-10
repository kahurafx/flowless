import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";

/*
 * P-04: how a payment is split. Pure (no I/O): the open items come from `open-items.ts`.
 * Oldest first by default, then arrears (a balance no document explains), the rest is held
 * as customer credit. Money is bigint minor units throughout.
 */

export const paymentPolicySchema = z.object({
  /** Which open document a payment settles first (oldest by issue date, or newest). */
  allocationOrder: z.enum(["oldest_first", "newest_first"]).default("oldest_first"),
});
export type PaymentPolicy = z.infer<typeof paymentPolicySchema>;

export const paymentPolicySetting = defineSetting<PaymentPolicy>({
  key: "billing.payments",
  module: "billing",
  label: "Payment allocation",
  description: "Which open invoice a payment settles first; arrears follow, then customer credit.",
  schema: paymentPolicySchema,
  default: { allocationOrder: "oldest_first" },
});

export interface OpenItem {
  documentId: string;
  issuedOn: string;
  open: bigint;
}

export interface PlannedAllocation {
  kind: "invoice" | "arrears" | "credit";
  documentId: string | null;
  amount: bigint;
}

/** Default allocation of `amount` over the open documents, then arrears, then credit. Zero-amount rows are omitted. */
export function planAllocation(input: { amount: bigint; items: readonly OpenItem[]; arrears: bigint; order: PaymentPolicy["allocationOrder"] }): PlannedAllocation[] {
  if (input.amount <= 0n) throw new Error("A payment amount must be positive");
  const sorted = input.items
    .filter((i) => i.open > 0n)
    // Stable: items of one date keep the order given (the caller orders them by when they were written).
    .sort((a, b) => (a.issuedOn === b.issuedOn ? 0 : a.issuedOn < b.issuedOn ? -1 : 1));
  if (input.order === "newest_first") sorted.reverse();
  let left = input.amount;
  const out: PlannedAllocation[] = [];
  for (const item of sorted) {
    if (left === 0n) break;
    const take = left < item.open ? left : item.open;
    out.push({ kind: "invoice", documentId: item.documentId, amount: take });
    left -= take;
  }
  if (left > 0n && input.arrears > 0n) {
    const take = left < input.arrears ? left : input.arrears;
    out.push({ kind: "arrears", documentId: null, amount: take });
    left -= take;
  }
  if (left > 0n) out.push({ kind: "credit", documentId: null, amount: left });
  return out;
}

/** Checks an explicit allocation against the open items; the unallocated remainder is held as credit. */
export function explicitAllocation(input: { amount: bigint; items: readonly OpenItem[]; explicit: readonly { documentId: string; amount: bigint }[] }): PlannedAllocation[] {
  const open = new Map(input.items.map((i) => [i.documentId, i.open]));
  const seen = new Set<string>();
  let used = 0n;
  const out: PlannedAllocation[] = [];
  for (const e of input.explicit) {
    if (e.amount <= 0n) throw new Error("An allocation amount must be positive");
    if (seen.has(e.documentId)) throw new Error("A document appears twice in the allocation");
    seen.add(e.documentId);
    const room = open.get(e.documentId) ?? 0n;
    if (e.amount > room) throw new Error(`Document ${e.documentId} has only ${room} open`);
    used += e.amount;
    out.push({ kind: "invoice", documentId: e.documentId, amount: e.amount });
  }
  if (used > input.amount) throw new Error("The allocation exceeds the payment");
  if (used < input.amount) out.push({ kind: "credit", documentId: null, amount: input.amount - used });
  return out;
}
