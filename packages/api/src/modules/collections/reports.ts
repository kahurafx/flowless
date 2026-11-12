import { STAGE_ACTIONS, TASK_STATUSES } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { accountScope, dateFilter, defineListReport, enumFilter, textFilter, uuidFilter } from "../../kernel/report-builder";
import { visibleAccountIds } from "../accounts";

/*
 * Collections' reports (X-01; D-01 "list printing remains an export"). The collector worklist is one row per task
 * with its stage, owner, age and amount; `reports.export` gives it as CSV or Excel for printing. It reads only
 * `collections.collection_task`, needs `collections:read`, and is confined to the accounts the member may see (K-03).
 */

export const collectorWorklist = defineListReport({
  key: "collections.collector_worklist",
  module: "collections",
  label: "Collector worklist",
  permissions: ["collections:read"],
  from: sql`collections.collection_task t`,
  columns: [
    { key: "taskId", label: "Task", type: "text", expr: sql`t.id::text` },
    { key: "accountId", label: "Account", type: "text", expr: sql`t.account_id::text` },
    { key: "stage", label: "Stage", type: "text", expr: sql`t.stage_name` },
    { key: "action", label: "Action", type: "text", expr: sql`t.action` },
    { key: "status", label: "Status", type: "text", expr: sql`t.status` },
    { key: "assigneeUserId", label: "Assigned to", type: "text", expr: sql`t.assignee_user_id::text` },
    { key: "overdueAmount", label: "Overdue", type: "money", expr: sql`t.overdue_amount` },
    { key: "daysOverdue", label: "Days overdue", type: "integer", expr: sql`t.days_overdue` },
    { key: "oldestDueOn", label: "Oldest due date", type: "date", expr: sql`t.oldest_due_on::text` },
    { key: "createdAt", label: "Raised", type: "timestamp", expr: sql`t.created_at` },
    { key: "ageDays", label: "Age (days)", type: "integer", expr: sql`floor(extract(epoch from (coalesce(t.closed_at, now()) - t.created_at)) / 86400)::int` },
  ],
  filters: [
    enumFilter("status", "Status", TASK_STATUSES, (v) => sql`t.status = ${v}`),
    enumFilter("action", "Action", STAGE_ACTIONS, (v) => sql`t.action = ${v}`),
    textFilter("stageKey", "Stage key", (v) => sql`t.stage_key = ${v}`),
    uuidFilter("assigneeUserId", "Assigned to", (v) => sql`t.assignee_user_id = ${v}::uuid`),
    dateFilter("raisedFrom", "Raised from", (v) => sql`t.created_at >= ${v}::date`),
  ],
  orderBy: sql`t.created_at, t.id`,
  scope: accountScope(sql`t.account_id`, async ({ tx, userId, scope }) => (scope.kind === "all" ? undefined : visibleAccountIds(tx, { userId, scope }))),
});

export const collectionsReports = [collectorWorklist];
