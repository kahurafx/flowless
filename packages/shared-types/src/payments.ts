/*
 * Payments vocabulary shared by the API, the database checks and the screens (P-01, P-05).
 * The state machine is pure: a payment's state is never an editable field, it is the newest
 * row of its append-only transition log, and a row may only follow the moves below. The
 * database refuses any other move (`payments.is_valid_move`), a test keeps the two in step.
 */

/** P-01: where the money came from. Provider adapters (M-Pesa C2B and STK, one bank, card) fill these in. */
export const PAYMENT_CHANNELS = ["mpesa_c2b", "mpesa_stk", "bank", "card", "cash", "cheque", "bulk"] as const;
export type PaymentChannel = (typeof PAYMENT_CHANNELS)[number];

/** P-09: the channels a cashier may record by hand. */
export const MANUAL_RECEIPT_CHANNELS = ["cash", "cheque", "bulk"] as const satisfies readonly PaymentChannel[];
export type ManualReceiptChannel = (typeof MANUAL_RECEIPT_CHANNELS)[number];

/** P-05: every state a payment can be in, all listed in one queue. */
export const PAYMENT_STATES = ["initiated", "pending", "received", "matched", "unmatched", "allocated", "reconciled", "failed", "reversed", "duplicate"] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];

/** The states a payment may start in: an initiated or pending push, a receipt, or a repeat of a reference already seen. */
export const PAYMENT_FIRST_STATES = ["initiated", "pending", "received", "duplicate"] as const satisfies readonly PaymentState[];

/** Where each state may go next. `failed`, `reversed` and `duplicate` are final. */
export const PAYMENT_MOVES: Readonly<Record<PaymentState, readonly PaymentState[]>> = {
  initiated: ["pending", "received", "failed"],
  pending: ["received", "failed"],
  received: ["matched", "unmatched"],
  matched: ["allocated", "reversed"],
  unmatched: ["matched", "reversed"],
  allocated: ["reconciled", "reversed"],
  reconciled: ["reversed"],
  failed: [],
  reversed: [],
  duplicate: [],
};

/** Can a payment in `from` (null: no log yet) move to `to`? */
export function canMovePayment(from: PaymentState | null, to: PaymentState): boolean {
  return from === null ? (PAYMENT_FIRST_STATES as readonly PaymentState[]).includes(to) : PAYMENT_MOVES[from].includes(to);
}

export const isFinalPaymentState = (state: PaymentState) => PAYMENT_MOVES[state].length === 0;
