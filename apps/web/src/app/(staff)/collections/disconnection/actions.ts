"use server";

import { runAction } from "@/data/run-action";
import { getApi } from "@/data/session";

/*
 * Server actions for the disconnection list, reconnection and service requests (D-03). Raising jobs is
 * idempotent in the API (the job id is derived from the task and attempt); the office records carry a
 * client-minted id so a retried submit replays. Exclusions and arrears are re-checked by the procedure.
 */

export async function raiseJobsAction(input: { taskIds: string[] }) {
  if (input.taskIds.length === 0) return { error: "Choose at least one account" } as const;
  if (input.taskIds.length > 200) return { error: "Choose at most 200 accounts at a time" } as const;
  return runAction((api) => api.collections.disconnection.raiseJobs({ taskIds: input.taskIds }));
}

/** A dial typed in a form: blank is "none", otherwise whole digits (B-12). */
function dialOf(text: string): { dial?: number } | { error: string } {
  const t = text.trim();
  if (t === "") return {};
  if (!/^\d{1,15}$/.test(t)) return { error: "The dial is whole digits only" };
  return { dial: Number(t) };
}

export async function recordDisconnectionAction(input: { taskId: string; reason: string; id: string; dial: string; rollover: boolean }) {
  if (!input.reason.trim()) return { error: "Say why the office is recording it" } as const;
  const dial = dialOf(input.dial);
  if ("error" in dial) return dial;
  return runAction((api) =>
    api.collections.disconnection
      .recordManual({ taskId: input.taskId, reason: input.reason.trim(), id: input.id, ...dial, ...(dial.dial !== undefined && input.rollover ? { rollover: true } : {}) })
      .then((r) => ({ requestId: r.requestId, finalBill: r.finalBill })),
  );
}

/** The whole list as CSV text for the browser to save. Reading changes nothing. */
export const exportListAction = async () =>
  runAction((api) => api.collections.disconnection.export().then((r) => ({ fileName: r.filename, csv: r.csv, rows: r.eligible + r.excluded })), { refresh: false });

async function accountIdOf(number: string) {
  if (!number.trim()) return null;
  const { api } = await getApi();
  const account = await api.accounts.get({ number: number.trim() }).catch(() => null);
  return account?.id ?? null;
}

/** A reconnection job through Work Orders, once the arrears are paid or a commitment is in good standing. */
export async function raiseReconnectionAction(input: { accountNumber: string; note: string }) {
  const accountId = await accountIdOf(input.accountNumber);
  if (!accountId) return { error: "No account with that number" } as const;
  return runAction((api) => api.collections.reconnection.raise({ accountId, ...(input.note.trim() ? { note: input.note.trim() } : {}) }).then((r) => ({ workOrderCode: r.workOrderCode, replayed: r.replayed })));
}

/** The office reconnects the account itself (no visit needed). */
export async function recordReconnectionAction(input: { accountNumber: string; reason: string; id: string; dial: string }) {
  if (!input.reason.trim()) return { error: "Say why the office is recording it" } as const;
  const dial = dialOf(input.dial);
  if ("error" in dial) return dial;
  const accountId = await accountIdOf(input.accountNumber);
  if (!accountId) return { error: "No account with that number" } as const;
  return runAction((api) => api.collections.reconnection.recordManual({ accountId, reason: input.reason.trim(), id: input.id, ...dial }).then((r) => ({ requestId: r.requestId })));
}
