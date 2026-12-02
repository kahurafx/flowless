import { exceptionAge, type AgeBucket, type ExceptionItem, type ExceptionType } from "@flowless/shared-types";
import { connection } from "next/server";
import { exceptions as demoExceptions } from "@/mocks/exceptions";
import { getAuth } from "@/server/auth";
import { selectWidgetGroups, summarise } from "@/lib/exceptions-summary";
import { canRaiseMeterCheck, meterCheckJobHref } from "@/lib/meter-check";
import { accountIdsOf, subjectView, type SubjectView } from "@/lib/staff-names";
import { accountLabels } from "./account-labels";
import { getApi, requirePermission } from "./session";

export interface ExceptionRow extends ExceptionItem {
  ageDays: number;
  ageBucket: AgeBucket;
  /** Where "Raise job" goes; null when this exception has none or the viewer may not raise it. */
  jobHref: string | null;
  /** The subject in words, with a link where the viewer may open one (staff members and settings). */
  about: SubjectView;
}

const DAY_MS = 86_400_000;

/**
 * Open and in-progress exceptions, oldest first (X-02, NF-24): the kernel's real queue,
 * plus demo rows for module queues that have not shipped yet (marked `demo`).
 * Also the members who can own one, and whether the viewer may act on them.
 */
export async function listExceptions(view: "active" | "resolved" = "active"): Promise<{
  asOf: Date;
  rows: ExceptionRow[];
  members: { id: string; name: string }[];
  canAct: boolean;
}> {
  // Age depends on "now": render it per request, never in a prerender or runtime prefetch
  // (cookies alone do not make a subtree request-time under partial prefetching).
  const [{ organization, access }] = await Promise.all([requirePermission("exceptions:read"), connection()]);
  const { api, headers } = await getApi();
  const [real, { members }] = await Promise.all([
    api.exceptions.list({ view, limit: 500 }),
    getAuth().api.listMembers({ headers, query: { organizationId: organization.id, limit: 500 } }),
  ]);
  const names = new Map(members.map((m) => [m.userId, m.user.name]));
  const asOf = new Date();
  const withAge = <T extends { raisedAt: Date }>(row: T) => {
    const age = exceptionAge(row.raisedAt, asOf, organization.settings.timeZone);
    return { ...row, ageDays: age.days, ageBucket: age.bucket };
  };
  const canRaise = canRaiseMeterCheck(organization.entitlements, access.permissions);
  const accountIds = organization.entitlements.includes("accounts") && access.permissions.includes("accounts:read") ? accountIdsOf(real.map((e) => ({ kind: e.subjectKind, ref: e.subjectRef }))) : [];
  const accounts = await accountLabels(accountIds);
  const viewer = { permissions: access.permissions, entitlements: organization.entitlements, names, accounts };

  const rows: ExceptionRow[] = [
    ...real.map((e) =>
      withAge({
        id: e.id,
        type: e.type as ExceptionType,
        source: e.source as ExceptionItem["source"],
        title: e.title,
        detail: e.detail,
        subject: { kind: e.subjectKind as ExceptionItem["subject"]["kind"], ref: e.subjectRef },
        owner: e.ownerUserId ? { id: e.ownerUserId, name: names.get(e.ownerUserId) ?? "Former member" } : null,
        raisedAt: e.raisedAt,
        status: e.status,
        occurrences: e.occurrences,
        retryable: e.retryable,
        jobHref: canRaise ? meterCheckJobHref(e) : null,
        about: subjectView({ kind: e.subjectKind, ref: e.subjectRef }, viewer),
      }),
    ),
    ...(view === "resolved" ? [] : demoExceptions)
      .filter((e) => e.org === organization.code && e.status !== "resolved")
      .map(({ org: _org, raisedDaysAgo, ...e }) =>
        withAge({ ...e, raisedAt: new Date(asOf.getTime() - raisedDaysAgo * DAY_MS), occurrences: 1, retryable: false, demo: true, jobHref: null, about: subjectView(e.subject, viewer) }),
      ),
  ];
  // Open items oldest first (worked from the top); resolved ones keep the API's newest-resolved-first order.
  if (view === "active") rows.sort((a, b) => a.raisedAt.getTime() - b.raisedAt.getTime());

  return {
    asOf,
    rows,
    members: members.map((m) => ({ id: m.userId, name: m.user.name })).sort((a, b) => a.name.localeCompare(b.name)),
    canAct: access.permissions.includes("exceptions:resolve"),
  };
}

/**
 * The summary page's numbers (X-02, NF-24): the scoped aggregate from `exceptions.summary` only,
 * so demo rows never count. Request-time, like the queue, because age depends on "now".
 */
export async function getExceptionSummary() {
  const [{ user, organization, access }] = await Promise.all([requirePermission("exceptions:read"), connection()]);
  const { api, headers } = await getApi();
  const [aggregate, mine, { members }] = await Promise.all([
    api.exceptions.summary(),
    api.exceptions.list({ ownerUserId: user.id, limit: 6 }),
    getAuth().api.listMembers({ headers, query: { organizationId: organization.id, limit: 500 } }),
  ]);
  const summary = summarise({ open: aggregate.open, days: aggregate.days, viewerId: user.id });
  return {
    summary,
    selection: selectWidgetGroups({ permissions: access.permissions, entitlements: organization.entitlements, open: aggregate.open }),
    names: new Map(members.map((m) => [m.userId, m.user.name])),
    viewerName: user.name,
    mine: mine.map((e) => {
      const age = exceptionAge(e.raisedAt, aggregate.asOf, organization.settings.timeZone);
      return { id: e.id, title: e.title, type: e.type as ExceptionType, ageDays: age.days, ageBucket: age.bucket };
    }),
  };
}

/** The viewer's oldest open items for the Overview (up to 6, from the scoped `exceptions.list`; demo rows never show). */
export async function getMyOpenItems() {
  const [{ user, organization }] = await Promise.all([requirePermission("exceptions:read"), connection()]);
  const { api } = await getApi();
  const asOf = new Date();
  const mine = await api.exceptions.list({ ownerUserId: user.id, limit: 6 });
  return {
    viewerName: user.name,
    items: mine.map((e) => {
      const age = exceptionAge(e.raisedAt, asOf, organization.settings.timeZone);
      return { id: e.id, title: e.title, type: e.type as ExceptionType, ageDays: age.days, ageBucket: age.bucket };
    }),
  };
}

/** Counts per queue for the dashboard. */
export async function exceptionCounts(): Promise<{
  byType: Partial<Record<ExceptionType, number>>;
  byBucket: Record<AgeBucket, number>;
  unowned: number;
  total: number;
}> {
  const { rows } = await listExceptions();
  const byType: Partial<Record<ExceptionType, number>> = {};
  const byBucket: Record<AgeBucket, number> = { fresh: 0, ageing: 0, overdue: 0 };
  for (const row of rows) {
    byType[row.type] = (byType[row.type] ?? 0) + 1;
    byBucket[row.ageBucket] += 1;
  }
  return { byType, byBucket, unowned: rows.filter((r) => !r.owner).length, total: rows.length };
}
