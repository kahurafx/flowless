import { filterApprovals, moduleOfKind, type ApprovalListParams } from "@/lib/approvals-view";
import { getApi, getSession } from "./session";
import { listPeople, nameOf } from "./people";

type Api = Awaited<ReturnType<typeof getApi>>["api"];
export type ApprovalView = "to_decide" | "open" | "closed";
export type ApprovalRow = Awaited<ReturnType<Api["approvals"]["list"]>>[number] & { requester: string };

const APPROVALS_PAGE_SIZE = 25;

/**
 * Approval requests the member is involved in (K-05): what waits for their decision, what is
 * open, and what has been decided. The kernel scopes and gates it; any member may open it.
 * Search and the kind and module filters apply here; paging is by offset, 25 a page.
 */
export async function listApprovals(view: ApprovalView, params: ApprovalListParams = {}) {
  const [{ api }, session, people] = await Promise.all([getApi(), getSession(), listPeople()]);
  const all = (await api.approvals.list({ view, limit: 500 })).map((r): ApprovalRow => ({ ...r, requester: nameOf(people, r.requestedByUserId) ?? "A colleague" }));
  const kinds = new Map(all.map((r) => [r.kind, r.kindLabel]));
  const modules = [...new Set(all.map((r) => moduleOfKind(r.kind)))].sort();
  const matching = filterApprovals(all, params);
  const offset = Math.max(0, Number.parseInt(params.after ?? "0", 10) || 0);
  const rows = matching.slice(offset, offset + APPROVALS_PAGE_SIZE);
  return {
    rows,
    nextCursor: offset + APPROVALS_PAGE_SIZE < matching.length ? String(offset + APPROVALS_PAGE_SIZE) : null,
    filtered: matching.length !== all.length,
    kinds: [...kinds].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
    modules,
    currency: session.organization.settings.currency,
    locale: session.organization.settings.locale,
    timeZone: session.organization.settings.timeZone,
  };
}
