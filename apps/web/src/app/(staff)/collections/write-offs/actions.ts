"use server";

import { WRITE_OFF_KINDS } from "@flowless/shared-types";
import { runAction } from "@/data/run-action";
import { getApi, getSession } from "@/data/session";
import { writeOffFromForm } from "@/lib/collections-money-view";

/*
 * Server actions for the write-off and penalty waiver screen (D-05). The request is checked against the live position
 * and reasons here (the same rules the form used), then the API checks them again and asks for the K-05 approval.
 */

export async function requestWriteOffAction(input: { id: string; accountId: string; kind: string; amount: string; reasonCode: string; note: string }) {
  const kind = WRITE_OFF_KINDS.find((k) => k === input.kind);
  if (!kind) return { error: "Choose write-off or penalty waiver" } as const;
  const [{ api }, { organization }] = await Promise.all([getApi(), getSession()]);
  const [position, reasons] = await Promise.all([api.collections.writeOffs.position({ accountId: input.accountId }).catch(() => null), api.collections.writeOffs.reasons({ kind })]);
  if (!position) return { error: "That account is not available to you" } as const;
  const built = writeOffFromForm({ kind, amount: input.amount, reasonCode: input.reasonCode, note: input.note }, { currency: organization.settings.currency, position, reasons });
  if (!built.ok) return { error: built.problems.join(". ") } as const;
  const v = built.value;
  return runAction((a) => a.collections.writeOffs.request({ id: input.id, accountId: input.accountId, kind: v.kind, amount: v.amount, reasonCode: v.reasonCode, note: v.note }).then((r) => ({ status: r.status })));
}

export const retryWriteOffPostAction = async (id: string) =>
  runAction((api) => api.collections.writeOffs.retryPost({ id }).then((r) => ({ outcome: r.outcome, reason: r.reason ?? null })));
