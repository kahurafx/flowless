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

/*
 * P-08: what a daily reconciliation can say about one payment. `matched` and `unverified` are
 * not problems (`unverified`: nothing from the provider covered this payment's channel that
 * day, so it stays `allocated`); every other kind is a discrepancy that raises a typed exception
 * until it clears or staff accept it with a reason. The `ledger_*` kinds are never acceptable:
 * they are repaired (post again, reverse), not waved through.
 */
export const RECONCILIATION_KINDS = [
  "matched",
  "unverified",
  "missed_callback",
  "missing_at_provider",
  "amount_mismatch",
  "duplicate",
  "fees",
  "ledger_missing",
  "ledger_orphan",
  "ledger_mismatch",
] as const;
export type ReconciliationKind = (typeof RECONCILIATION_KINDS)[number];

export const RECONCILIATION_PROBLEM_KINDS = RECONCILIATION_KINDS.filter((k) => k !== "matched" && k !== "unverified");
/** Kinds staff may accept with a reason; ledger discrepancies must be fixed instead. */
export const RECONCILIATION_ACCEPTABLE_KINDS = ["missed_callback", "missing_at_provider", "amount_mismatch", "duplicate", "fees"] as const satisfies readonly ReconciliationKind[];

/** The exception type each discrepancy raises. */
export const RECONCILIATION_EXCEPTION_TYPE = {
  missed_callback: "MISSED_CALLBACK",
  missing_at_provider: "MISSING_AT_PROVIDER",
  amount_mismatch: "AMOUNT_MISMATCH",
  duplicate: "DUPLICATE_PAYMENT",
  fees: "PROVIDER_FEES",
  ledger_missing: "LEDGER_PAYMENT_MISMATCH",
  ledger_orphan: "LEDGER_PAYMENT_MISMATCH",
  ledger_mismatch: "LEDGER_PAYMENT_MISMATCH",
} as const;
