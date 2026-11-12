import { connection } from "next/server";
import { accountLabels } from "./account-labels";
import { collectionsFrame, requireCollections } from "./collection-tasks";
import { listPeople } from "./people";
import { getApi } from "./session";
import { exclusionReasonOf, pageOf, requestKindOf, requestResultOf } from "@/lib/collection-tasks-view";

export const LIST_PAGE = 200;

/** The disconnection list as of today: eligible accounts and those kept off with their reasons, one page at a time (`truncated` and `nextOffset` say there is more). */
export async function getDisconnectionList(params: { offset?: string | undefined; reason?: string | undefined }) {
  await connection();
  const session = await requireCollections();
  const { api } = await getApi();
  const offset = pageOf(params.offset);
  const [list, people] = await Promise.all([api.collections.disconnection.list({ limit: LIST_PAGE, offset }), listPeople()]);
  const reason = exclusionReasonOf(params.reason);
  return {
    list: { ...list, excluded: reason ? list.excluded.filter((e) => e.reasons.some((r) => r.reason === reason)) : list.excluded },
    offset,
    reason: reason ?? null,
    people,
    ...collectionsFrame(session),
  };
}

/** Disconnection and reconnection requests with their results (D-03), newest first. */
export async function listServiceRequests(params: { kind?: string | undefined; state?: string | undefined; result?: string | undefined }) {
  await connection();
  const session = await requireCollections();
  const { api } = await getApi();
  const kind = requestKindOf(params.kind);
  const result = requestResultOf(params.result);
  const rows = await api.collections.requests.list({ limit: 500, ...(kind ? { kind } : {}), ...(params.state === "open" ? { open: true } : {}) });
  const wanted = rows.filter((r) => (result ? r.result === result : true) && (params.state === "closed" ? r.closedAt !== null : true));
  const [labels, people] = await Promise.all([accountLabels(wanted.map((r) => r.accountId)), listPeople()]);
  return { requests: wanted, labels, people, truncated: rows.length === 500, ...collectionsFrame(session) };
}
