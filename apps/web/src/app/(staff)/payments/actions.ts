"use server";

import { MANUAL_RECEIPT_CHANNELS } from "@flowless/shared-types";
import { findAccounts } from "@/data/accounts";
import { runAction } from "@/data/run-action";
import { getApi, getSession } from "@/data/session";
import { parseAmount } from "@/lib/money-input";
import { optionalText } from "@/lib/optional-text";

/*
 * Server actions for the Payments screens. Every change goes through the procedure, which checks
 * licence, permission and scope; a refusal comes back as the dialog's message. Commands that can
 * be retried carry the id their dialog minted (the manual receipt) or are idempotent in the API.
 */

export const retryPostingAction = async (paymentEventId: string) => runAction((api) => api.payments.retryPosting({ paymentEventId }).then(() => null));

export async function reversePaymentAction(input: { paymentEventId: string; reason: string }) {
  if (!input.reason.trim()) return { error: "Say why" } as const;
  return runAction((api) => api.payments.reverse({ paymentEventId: input.paymentEventId, reason: input.reason.trim() }).then(() => null));
}

/** Staff-chosen account for an unmatched payment: found by number, then assigned with a reason (P-06). Nothing is assigned by itself. */
export async function assignSuspenseAction(input: { paymentEventId: string; accountNumber: string; reason: string }) {
  if (!input.reason.trim()) return { error: "Say why" } as const;
  const { api } = await getApi();
  const account = await api.accounts.get({ number: input.accountNumber.trim() }).catch(() => null);
  if (!account) return { error: `No account ${input.accountNumber.trim()}, or it is outside the areas you can see` } as const;
  return runAction((a) => a.payments.suspense.assign({ paymentEventId: input.paymentEventId, accountId: account.id, reason: input.reason.trim() }).then(() => null));
}

export async function rejectSuspenseAction(input: { paymentEventId: string; reason: string }) {
  if (!input.reason.trim()) return { error: "Say why" } as const;
  return runAction((api) => api.payments.suspense.reject({ paymentEventId: input.paymentEventId, reason: input.reason.trim() }).then(() => null));
}

export const searchAccountNumbersAction = async (q: string) => runAction(() => findAccounts(q), { refresh: false });

/** P-09: the id was minted by the dialog, so a retried submit replays instead of recording twice. */
export async function recordReceiptAction(input: { id: string; channel: string; reference: string; amountText: string; accountNumber: string; payerName: string; payerPhone: string; note: string }) {
  const channel = MANUAL_RECEIPT_CHANNELS.find((c) => c === input.channel);
  if (!channel) return { error: "Choose cash, cheque or bulk" } as const;
  const { organization } = await getSession();
  const currency = organization.settings.currency;
  const amount = parseAmount(input.amountText, currency);
  if (amount === null) return { error: "Enter the amount as money, like 1250.00" } as const;
  if (!input.reference.trim()) return { error: "A reference is required (receipt book number, cheque number or bulk reference)" } as const;
  if (!input.accountNumber.trim()) return { error: "Give the account number" } as const;
  return runAction((api) =>
    api.payments.receipts
      .record({
        id: input.id,
        channel,
        reference: input.reference.trim(),
        amount,
        currency,
        accountNumber: input.accountNumber.trim(),
        ...optionalText("payerName", input.payerName),
        ...optionalText("payerPhone", input.payerPhone),
        ...optionalText("note", input.note),
      })
      .then((r) => ({ pending: r.status === "pending_approval" })),
  );
}

export async function requestCancellationAction(input: { paymentEventId: string; reasonCode: string; note: string }) {
  if (!input.note.trim()) return { error: "Say why" } as const;
  if (!input.reasonCode) return { error: "Choose a reason" } as const;
  return runAction((api) => api.payments.receipts.requestCancellation({ paymentEventId: input.paymentEventId, reasonCode: input.reasonCode, note: input.note.trim() }).then((r) => ({ approvalId: r.approvalId })));
}

export async function confirmClaimAction(input: { claimId: string; reason: string }) {
  if (!input.reason.trim()) return { error: "Say why" } as const;
  return runAction((api) => api.payments.claims.confirm({ claimId: input.claimId, reason: input.reason.trim() }).then(() => null));
}

export async function rejectClaimAction(input: { claimId: string; reason: string }) {
  if (!input.reason.trim()) return { error: "Say why" } as const;
  return runAction((api) => api.payments.claims.reject({ claimId: input.claimId, reason: input.reason.trim() }).then(() => null));
}

/** Staff record a claim on behalf of a caller: it never applies a payment on the claimer's word. */
export async function recordClaimAction(input: { transactionCode: string; accountNumber: string; note: string }) {
  if (!input.transactionCode.trim() || !input.accountNumber.trim()) return { error: "Give the transaction code and the account number" } as const;
  return runAction((api) => api.payments.claims.record({ transactionCode: input.transactionCode.trim(), accountNumber: input.accountNumber.trim(), note: input.note.trim() }).then((r) => ({ status: r.status })));
}

/* ---------- statement import (P-01): announce, PUT, confirm, stage; then preview and commit ---------- */

export async function announceStatementAction(input: { fileId: string; batchId: string; fileName: string; sizeBytes: number }) {
  return runAction(
    (api) => api.files.announce({ id: input.fileId, subjectKind: "payment_statement", subjectId: input.batchId, fileName: input.fileName, mimeType: "text/csv", sizeBytes: input.sizeBytes }),
    { refresh: false },
  );
}
export const confirmStatementFileAction = async (id: string) => runAction((api) => api.files.confirm({ id }), { refresh: false });
export const stageStatementAction = async (input: { batchId: string; fileId: string }) => runAction((api) => api.payments.statements.stage(input).then((r) => ({ batchId: r.batchId })));

export const commitStatementAction = async (input: { batchId: string; allowErrors: boolean }) => runAction((api) => api.payments.statements.commit(input).then(() => null));

/* ---------- reconciliation (P-08) ---------- */

export async function runReconciliationAction(day: string) {
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return { error: "Enter the day as a date" } as const;
  return runAction((api) => api.payments.reconciliation.run(day ? { day } : {}).then(() => null));
}

export async function acceptDiscrepancyAction(input: { day: string; itemKey: string; reason: string }) {
  if (!input.reason.trim()) return { error: "Say why" } as const;
  return runAction((api) => api.payments.reconciliation.accept({ day: input.day, itemKey: input.itemKey, reason: input.reason.trim() }).then(() => null));
}
