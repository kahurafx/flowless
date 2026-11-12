"use server";

import { runAction } from "@/data/run-action";
import { getApi } from "@/data/session";
import { getSession } from "@/data/session";
import { scheduleHint } from "@/lib/collection-tasks-view";
import { parseAmount } from "@/lib/money-input";

/*
 * Server actions for the commitment screens (D-02). Money is typed as text and becomes minor units here,
 * in the organization's currency; the API checks the kind's limits and the schedule again.
 */

export async function createCommitmentAction(input: { id: string; accountNumber: string; kind: string; total: string; startsOn: string; installments: { dueOn: string; amount: string }[]; note: string }) {
  const { organization } = await getSession();
  const currency = organization.settings.currency;
  if (!input.accountNumber.trim()) return { error: "Give the account number" } as const;
  const total = parseAmount(input.total, currency);
  const installments = input.installments.map((i) => ({ dueOn: i.dueOn, amount: parseAmount(i.amount, currency) }));
  const hint = scheduleHint(total, installments);
  if (hint || total === null) return { error: hint ?? "Enter the total as an amount like 5000.00" } as const;
  if (input.startsOn && !/^\d{4}-\d{2}-\d{2}$/.test(input.startsOn)) return { error: "Enter the start date as a date" } as const;
  const { api } = await getApi();
  const account = await api.accounts.get({ number: input.accountNumber.trim() }).catch(() => null);
  if (!account) return { error: "No account with that number" } as const;
  return runAction((api2) =>
    api2.collections.commitments
      .create({
        id: input.id,
        accountId: account.id,
        kind: input.kind,
        total,
        ...(input.startsOn ? { startsOn: input.startsOn } : {}),
        installments: installments.map((i) => ({ dueOn: i.dueOn, amount: i.amount ?? 0n })),
        ...(input.note.trim() ? { note: input.note.trim() } : {}),
      })
      .then((c) => ({ id: c.id })),
  );
}

export async function cancelCommitmentAction(input: { id: string; note: string }) {
  if (!input.note.trim()) return { error: "Say why it is withdrawn" } as const;
  return runAction((api) => api.collections.commitments.cancel({ id: input.id, note: input.note.trim() }).then(() => null));
}

/** The daily default check, on demand: marks commitments with an unpaid installment past grace as defaulted, and paid ones as completed. */
export const checkCommitmentsAction = async () => runAction((api) => api.collections.commitments.check());
