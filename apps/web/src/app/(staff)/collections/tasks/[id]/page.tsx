import Link from "next/link";
import { Suspense } from "react";
import { AccountLink, StageActionBadge, TaskStatusBadge } from "@/components/collections/badges";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { getCollectionTask, personName } from "@/data/collection-tasks";
import { TASK_EVENT_LABELS, ageText, outcomeLabel } from "@/lib/collection-tasks-view";
import { formatDay } from "@/lib/billing-view";
import { formatWhen } from "@/lib/dates";
import { TaskActions } from "../task-actions";

export async function generateMetadata() {
  return { title: "Collection task" };
}

export default function CollectionTaskPage({ params }: PageProps<"/collections/tasks/[id]">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Task params={params} />
    </Suspense>
  );
}

async function Task({ params }: { params: PageProps<"/collections/tasks/[id]">["params"] }) {
  const { id } = await params;
  const { task, people, ...frame } = await getCollectionTask(id);
  const facts: [string, React.ReactNode][] = [
    ["Account", <AccountLink key="a" number={task.accountNumber} name={task.customerName} />],
    ["Overdue when raised", <MoneyText key="m" value={{ amountMinor: task.overdueAmount, currency: frame.currency }} locale={frame.locale} />],
    ["Days overdue when raised", String(task.daysOverdue)],
    ["Oldest due date", formatDay(task.oldestDueOn, frame.locale)],
    ["Assigned to", personName(people, task.assigneeUserId) ?? "Nobody yet"],
    ["Raised", `${formatWhen(task.createdAt, frame.locale, frame.timeZone)} (${ageText(task.ageDays)}${task.closedAt ? " until it closed" : " ago"})`],
    ...(task.closedAt ? ([["Closed", formatWhen(task.closedAt, frame.locale, frame.timeZone)]] as [string, React.ReactNode][]) : []),
  ];
  return (
    <>
      <PageHeader
        eyebrow="Collection task"
        title={task.stageName}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <TaskStatusBadge status={task.status} />
            <StageActionBadge action={task.action} />
            {task.includesImported && <Badge variant="outline">Includes imported legacy balances</Badge>}
            <Link href="/collections/tasks" className="text-primary hover:underline">
              All tasks
            </Link>
          </span>
        }
        actions={frame.can.manage ? <TaskActions id={task.id} status={task.status} assigneeUserId={task.assigneeUserId} people={people} /> : undefined}
      />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <section aria-labelledby="facts" className="rounded-xl border bg-card p-4">
          <h2 id="facts" className="mb-3 font-semibold">
            Facts
          </h2>
          <dl className="grid gap-3 text-sm">
            {facts.map(([label, value]) => (
              <div key={label} className="grid gap-0.5">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {task.action === "disconnection_list" && (
            <p className="mt-4 text-sm">
              <Link href="/collections/disconnection" className="text-primary hover:underline">
                Open the disconnection list
              </Link>{" "}
              to raise the job or see what keeps an account off it.
            </p>
          )}
        </section>
        <section aria-labelledby="history" className="rounded-xl border bg-card p-4">
          <h2 id="history" className="mb-3 font-semibold">
            History
          </h2>
          <ol className="grid gap-4">
            {[...task.events].reverse().map((e) => (
              <li key={e.id} className="grid gap-0.5 border-l-2 pl-3 text-sm">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{TASK_EVENT_LABELS[e.kind] ?? e.kind}</span>
                  {e.outcome && <Badge variant="secondary">{outcomeLabel(e.outcome)}</Badge>}
                  {e.kind === "assigned" && <span className="text-muted-foreground">to {personName(people, e.assigneeUserId) ?? "nobody"}</span>}
                </span>
                {e.note && <span>{e.note}</span>}
                <span className="text-xs text-muted-foreground">
                  {formatWhen(e.createdAt, frame.locale, frame.timeZone)} · {e.actorUserId ? (personName(people, e.actorUserId) ?? "A colleague") : "The system"}
                </span>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </>
  );
}
