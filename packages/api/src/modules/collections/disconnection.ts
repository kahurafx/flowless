import type { Transaction } from "@flowless/db";
import { OPEN_TASK_STATUSES, type ExclusionReason } from "@flowless/shared-types";
import { accountRefsById } from "../accounts";
import { todayOf } from "./common";
import { exclusionsFor } from "./exclusions";
import { listTasks, presentTask } from "./tasks";
import { organizationTimeZone } from "../../kernel/regional";

/*
 * The disconnection list (D-02, D-03): accounts whose stage action is `disconnection_list` and whose task is
 * still open, split into those that may be disconnected and those that may not, each with its reasons. The list
 * is derived on every call (a commitment kept, a dispute opened or a claim made after the last run shows
 * immediately), so an account in good standing never appears among the eligible. Work Orders turns an eligible
 * entry into a disconnection job (N5); with Work Orders off the office acts on the list.
 */

export interface DisconnectionEntry {
  taskId: string;
  accountId: string;
  accountNumber: string | null;
  customerName: string | null;
  stageKey: string;
  overdueAmount: bigint;
  daysOverdue: number;
  oldestDueOn: string;
  includesImported: boolean;
  assigneeUserId: string | null;
  createdAt: Date;
}

export interface DisconnectionList {
  asOf: string;
  /** True when more open entries exist beyond this page: ask again with `offset` = `nextOffset`. */
  truncated: boolean;
  nextOffset: number | null;
  eligible: DisconnectionEntry[];
  excluded: (DisconnectionEntry & { reasons: { reason: ExclusionReason; detail: string; ref: string | null }[] })[];
}

export const DISCONNECTION_PAGE = 500;

/**
 * One page of the list, oldest task first. Entries of a page are split into eligible and excluded; `truncated`
 * says there are more pages, so a consumer never mistakes a page for the whole list.
 */
export async function disconnectionList(tx: Transaction, options: { asOf?: string; limit?: number; offset?: number } = {}): Promise<DisconnectionList> {
  const asOf = options.asOf ?? (await todayOf(tx));
  const limit = Math.min(Math.max(options.limit ?? DISCONNECTION_PAGE, 1), 2000);
  const offset = options.offset ?? 0;
  const fetched = (await listTasks(tx, { open: true, action: "disconnection_list", limit: limit + 1, offset })).filter((t) => (OPEN_TASK_STATUSES as readonly string[]).includes(t.status));
  const truncated = fetched.length > limit;
  const tasks = fetched.slice(0, limit);
  const ids = [...new Set(tasks.map((t) => t.accountId))];
  const refs = await accountRefsById(tx, ids);
  const timeZone = await organizationTimeZone(tx);
  const exclusions = await exclusionsFor(tx, ids, asOf);
  const out: DisconnectionList = { asOf, truncated, nextOffset: truncated ? offset + limit : null, eligible: [], excluded: [] };
  for (const t of tasks) {
    const view = presentTask(t, timeZone, refs.get(t.accountId));
    const entry: DisconnectionEntry = {
      taskId: t.id,
      accountId: t.accountId,
      accountNumber: view.accountNumber,
      customerName: view.customerName,
      stageKey: t.stageKey,
      overdueAmount: t.overdueAmount,
      daysOverdue: t.daysOverdue,
      oldestDueOn: t.oldestDueOn,
      includesImported: t.includesImported,
      assigneeUserId: t.assigneeUserId,
      createdAt: t.createdAt,
    };
    const reasons = exclusions.get(t.accountId);
    if (reasons?.length) out.excluded.push({ ...entry, reasons });
    else out.eligible.push(entry);
  }
  return out;
}
