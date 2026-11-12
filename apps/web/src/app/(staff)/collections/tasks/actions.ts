"use server";

import { accountLabels } from "@/data/account-labels";
import { runAction } from "@/data/run-action";
import { STAFF_OUTCOMES } from "@/lib/collection-tasks-view";

/*
 * Server actions for the collector task screens (D-01). Every step carries a client-minted `eventId`
 * (minted when its dialog opens), so a retried submit is a replay and not a second event. The procedures
 * check `collections:manage`, that the assignee is a member and the task's state.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function assignTaskAction(input: { id: string; assigneeUserId: string; eventId: string }) {
  if (!UUID.test(input.assigneeUserId)) return { error: "Choose who it goes to" } as const;
  return runAction((api) => api.collections.tasks.assign({ id: input.id, assigneeUserId: input.assigneeUserId, eventId: input.eventId }).then(() => null));
}

export const startTaskAction = async (input: { id: string; eventId: string }) => runAction((api) => api.collections.tasks.start(input).then(() => null));

export async function noteTaskAction(input: { id: string; note: string; eventId: string }) {
  if (!input.note.trim()) return { error: "Write the note" } as const;
  return runAction((api) => api.collections.tasks.note({ id: input.id, note: input.note.trim(), eventId: input.eventId }).then(() => null));
}

export async function completeTaskAction(input: { id: string; outcome: string; note: string; eventId: string }) {
  const outcome = STAFF_OUTCOMES.find((o) => o === input.outcome);
  if (!outcome) return { error: "Choose what came of it" } as const;
  return runAction((api) => api.collections.tasks.complete({ id: input.id, outcome, ...(input.note.trim() ? { note: input.note.trim() } : {}), eventId: input.eventId }).then(() => null));
}

export async function cancelTaskAction(input: { id: string; note: string; eventId: string }) {
  if (!input.note.trim()) return { error: "Say why it is cancelled" } as const;
  return runAction((api) => api.collections.tasks.cancel({ id: input.id, note: input.note.trim(), eventId: input.eventId }).then(() => null));
}

/** A run's result with account numbers for the first 100 accounts it lists (each costs a read; the rest show a short id). */
async function withLabels<T extends { hits: { accountId: string }[] }>(result: T) {
  const labels = await accountLabels(result.hits.slice(0, 100).map((h) => h.accountId));
  return { ...result, labels: Object.fromEntries([...labels].map(([id, l]) => [id, `${l.number} · ${l.customerName}`])) as Record<string, string> };
}

/** What a run would do today (or on a day): nothing is written. */
export async function previewRunAction(asOf: string) {
  if (asOf && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return { error: "Enter the day as a date" } as const;
  return runAction(async (api) => withLabels(await api.collections.runs.preview(asOf ? { asOf } : {})), { refresh: false });
}

/** Runs the evaluation now. Running it twice raises nothing twice. */
export async function evaluateRunAction(asOf: string) {
  if (asOf && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return { error: "Enter the day as a date" } as const;
  return runAction(async (api) => withLabels(await api.collections.runs.evaluate(asOf ? { asOf } : {})));
}

/** The daily commitment check, on demand (D-02). */
export const checkCommitmentsAction = async () => runAction((api) => api.collections.commitments.check());
