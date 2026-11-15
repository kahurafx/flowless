import { ArrowRightIcon, CircleCheckIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { AgeBar, RankedBars, StatTile, TrendChart } from "@/components/exceptions/summary-charts";
import { PageHeader } from "@/components/shell/page-header";
import { AgeBadge, exceptionTypeLabel } from "@/components/status-badges";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { getExceptionSummary } from "@/data/exceptions";
import { moduleLabel, queueHref, WIDGET_GROUPS } from "@/lib/exceptions-summary";

export const metadata = { title: "Exceptions" };

// X-02, NF-24: the summary says where the work is; the grid at /exceptions/queue is where it is done.
// Old deep links (/exceptions?type=...) are redirected to the grid in next.config.ts.
export default function ExceptionsSummaryPage() {
  return (
    <>
      <PageHeader
        title="Exceptions"
        description="What the system could not finish on its own, and where it is waiting."
        actions={
          <Button render={<Link href="/exceptions/queue" />}>
            View all exceptions
            <ArrowRightIcon data-icon="inline-end" />
          </Button>
        }
      />
      <Suspense fallback={<SummarySkeleton />}>
        <Summary />
      </Suspense>
    </>
  );
}

const labelOf = Object.fromEntries(WIDGET_GROUPS.map((g) => [g.id, g.label]));

function Card({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={`flex flex-col gap-3 rounded-xl border bg-card p-4 ${className ?? ""}`}>
      <h2 className="text-sm font-semibold">{title}</h2>
      {children}
    </section>
  );
}

async function Summary() {
  const { summary, selection, names, viewerName, mine } = await getExceptionSummary();
  const { total, byBucket } = summary;
  const clearLabels = selection.clear.map((id) => labelOf[id]).join(", ");

  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="stats" className="grid gap-3 sm:grid-cols-5">
        <h2 id="stats" className="sr-only">
          Summary
        </h2>
        <StatTile label="Open" value={total} href={queueHref()} />
        <StatTile label="Overdue" value={byBucket.overdue} tone="text-age-overdue" href={queueHref({ age: "overdue" })} />
        <StatTile label="Ageing" value={byBucket.ageing} tone="text-age-ageing" href={queueHref({ age: "ageing" })} />
        <StatTile label="Unassigned" value={summary.unowned} href={queueHref({ owner: "Unassigned" })} />
        <StatTile label="Mine" value={summary.mine} href={queueHref({ owner: viewerName })} />
      </section>

      {total === 0 ? (
        <p className="flex items-center gap-3 rounded-xl border bg-card p-6 text-sm text-muted-foreground">
          <CircleCheckIcon className="size-5 text-age-fresh" aria-hidden />
          <span>
            Nothing needs attention. Every account, payment and message in your scope is accounted for
            {clearLabels ? ` (${clearLabels} are clear)` : ""}.
          </span>
        </p>
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="How long they have waited">
              <AgeBar counts={byBucket} />
            </Card>
            <Card title="My open items">
              {mine.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nothing is assigned to you.</p>
              ) : (
                <ul className="flex flex-col divide-y">
                  {mine.map((m) => (
                    <li key={m.id}>
                      <Link href={queueHref({ type: m.type, owner: viewerName })} className="flex items-center gap-3 py-2 text-sm hover:underline">
                        <AgeBadge days={m.ageDays} bucket={m.ageBucket} />
                        <span className="min-w-0 flex-1 truncate">{m.title}</span>
                        <span className="hidden text-xs text-muted-foreground sm:inline">{exceptionTypeLabel[m.type]}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card title="By module">
              <RankedBars rows={summary.byModule} label={moduleLabel} href={(key) => queueHref({ module: key })} />
            </Card>
            <Card title="Workload by owner">
              <RankedBars
                rows={summary.workload}
                label={(id) => (id === null ? "Unassigned" : (names.get(id) ?? "Former member"))}
                href={(id) => queueHref({ owner: id === null ? "Unassigned" : (names.get(id) ?? "Unassigned") })}
              />
            </Card>
          </div>

          <Card title="Raised and resolved">
            {summary.trend.raised + summary.trend.resolved === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing was raised or resolved in the last 30 days.</p>
            ) : (
              <TrendChart days={summary.trend.days} raised={summary.trend.raised} resolved={summary.trend.resolved} />
            )}
          </Card>

          {selection.shown.length > 0 && (
            <div className="grid gap-4 lg:grid-cols-2">
              {selection.shown.map((id) => {
                const group = summary.groups[id];
                if (!group) return null;
                return (
                  <Card key={id} title={`${labelOf[id]} (${group.count})`}>
                    <RankedBars rows={group.byType} label={(t) => exceptionTypeLabel[t]} href={(t) => queueHref({ type: t })} />
                  </Card>
                );
              })}
            </div>
          )}

          {selection.clear.length > 0 && (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <CircleCheckIcon className="size-4 text-age-fresh" aria-hidden />
              Nothing waiting in {clearLabels}.
            </p>
          )}
        </>
      )}

      <div>
        <Button variant="outline" render={<Link href="/exceptions/queue" />}>
          View all exceptions
          <ArrowRightIcon data-icon="inline-end" />
        </Button>
      </div>
    </div>
  );
}

function SummarySkeleton() {
  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-3 sm:grid-cols-5">
        {[0, 1, 2, 3, 4].map((i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <Skeleton className="h-48" />
    </div>
  );
}
