import Link from "next/link";
import { Suspense } from "react";
import { AccountLink, PageLinks, StageActionBadge, TaskStatusBadge, ViewLinks } from "@/components/collections/badges";
import { ListFilters } from "@/components/list-filters";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { labelsFor, listCollectionTasks, personName } from "@/data/collection-tasks";
import { TASK_VIEWS, ageText, pageOf, stageActionOptions, taskAgeTone } from "@/lib/collection-tasks-view";
import { formatWhen } from "@/lib/dates";

export const metadata = { title: "Collection tasks" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

const VIEW_HELP: Record<string, string> = {
  open: "Every task still to be worked: reminders and notices that could not be sent, collector visits and disconnection-list entries.",
  mine: "Tasks assigned to you that are not closed yet.",
  worklist: "Open collector tasks: the calls and visits to be made, oldest first.",
  closed: "Tasks that were completed or cancelled, with how they ended.",
};

// D-01: tasks the staged rules raise, worked by collectors.
export default function CollectionTasksPage({ searchParams }: PageProps<"/collections/tasks">) {
  return (
    <>
      <PageHeader
        title="Collection tasks"
        description="Tasks raised by the collection stages for accounts with overdue bills. A collector assigns, starts, notes and completes each one; every step is kept in its history."
        actions={
          <Button variant="outline" render={<Link href="/collections/tasks/runs" />}>
            Runs and preview
          </Button>
        }
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Tasks searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Tasks({ searchParams }: { searchParams: PageProps<"/collections/tasks">["searchParams"] }) {
  const params = await searchParams;
  const data = await listCollectionTasks({ view: one(params.view), action: one(params.action), status: one(params.status), assignee: one(params.assignee), page: pageOf(one(params.page)) });
  const labels = await labelsFor(data.tasks.map((t) => t.accountId));
  const qs = (extra: Record<string, string | undefined>) => {
    const next = new URLSearchParams();
    for (const key of ["view", "action", "status", "assignee"]) {
      const v = one(params[key]);
      if (v) next.set(key, v);
    }
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) next.delete(k);
      else next.set(k, v);
    }
    const text = next.toString();
    return `/collections/tasks${text ? `?${text}` : ""}`;
  };
  return (
    <>
      <ViewLinks label="Task views" current={data.view} items={TASK_VIEWS.map((v) => ({ key: v.value, label: v.label, href: `/collections/tasks?view=${v.value}` }))} />
      <p className="mb-3 text-sm text-muted-foreground">{VIEW_HELP[data.view]}</p>
      <ListFilters
        filters={[
          ...(data.view === "worklist" ? [] : [{ param: "action", label: "Any action", options: stageActionOptions }]),
          ...(data.view === "closed" ? [{ param: "status", label: "Done or cancelled", options: [{ value: "done", label: "Done" }, { value: "cancelled", label: "Cancelled" }] }] : []),
          ...(data.view === "mine" ? [] : [{ param: "assignee", label: "Anyone", options: [{ value: "none", label: "Unassigned" }, ...data.people.map((p) => ({ value: p.id, label: p.name }))] }]),
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Collection tasks</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Account</TableHead>
              <TableHead scope="col">Stage</TableHead>
              <TableHead scope="col" className="text-right">
                Overdue
              </TableHead>
              <TableHead scope="col" className="text-right">
                Days overdue
              </TableHead>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col">Assigned to</TableHead>
              <TableHead scope="col">{data.view === "closed" ? "Closed" : "Age"}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.tasks.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                  {data.view === "mine" ? "Nothing is assigned to you." : "No tasks match."}
                </TableCell>
              </TableRow>
            ) : (
              data.tasks.map((t) => (
                <TableRow key={t.id}>
                  <TableCell>
                    <AccountLink number={t.accountNumber ?? labels.get(t.accountId)?.number ?? null} name={t.customerName ?? labels.get(t.accountId)?.customerName ?? null} />
                  </TableCell>
                  <TableCell>
                    <Link href={`/collections/tasks/${t.id}`} className="font-medium text-primary hover:underline">
                      {t.stageName}
                    </Link>
                    <span className="mt-0.5 block">
                      <StageActionBadge action={t.action} />
                      {t.includesImported && (
                        <Badge variant="outline" className="ml-1" title="Counts legacy balances imported into the platform">
                          Includes imported
                        </Badge>
                      )}
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: t.overdueAmount, currency: data.currency }} locale={data.locale} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{t.daysOverdue}</TableCell>
                  <TableCell>
                    <TaskStatusBadge status={t.status} />
                  </TableCell>
                  <TableCell>{personName(data.people, t.assigneeUserId) ?? <span className="text-muted-foreground">Unassigned</span>}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {data.view === "closed" && t.closedAt ? formatWhen(t.closedAt, data.locale, data.timeZone, "date") : <Badge variant={taskAgeTone(t.ageDays)}>{ageText(t.ageDays)}</Badge>}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <PageLinks previous={data.page > 0 ? qs({ page: data.page === 1 ? undefined : String(data.page - 1) }) : null} next={data.hasMore ? qs({ page: String(data.page + 1) }) : null} />
    </>
  );
}
