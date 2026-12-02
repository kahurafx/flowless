import Link from "next/link";
import { Suspense } from "react";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { listExceptions } from "@/data/exceptions";
import { getSession } from "@/data/session";
import { cn } from "@/lib/utils";
import { ExceptionsQueue } from "./exceptions-queue";

export const metadata = { title: "All exceptions" };

// X-02: the exception queue is the main operational screen. NF-24: owner and age on every row.
export default function ExceptionsPage({ searchParams }: PageProps<"/exceptions/queue">) {
  return (
    <>
      <PageHeader
        title="All exceptions"
        description="Everything the system could not finish on its own: who owns it and how long it has waited."
        actions={
          <Button variant="outline" render={<Link href="/exceptions" />}>
            Summary
          </Button>
        }
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Queue searchParams={searchParams} />
      </Suspense>
    </>
  );
}

// Deep links: /exceptions/queue?type=, ?age=, ?owner=, ?module= (the raising module).
const FILTER_PARAMS = { type: "type", age: "ageBucket", owner: "owner", module: "source" } as const;

async function Queue({ searchParams }: { searchParams: PageProps<"/exceptions/queue">["searchParams"] }) {
  const params = await searchParams;
  const view = params.view === "resolved" ? "resolved" : "active";
  const [{ rows, members, canAct }, { organization }] = await Promise.all([listExceptions(view), getSession()]);
  const initialFilters = Object.entries(FILTER_PARAMS).flatMap(([param, id]) => {
    const value = params[param];
    return typeof value === "string" ? [{ id, value }] : [];
  });
  return (
    <>
      <nav aria-label="Exception views" className="mb-4 flex flex-wrap gap-1">
        {(
          [
            ["active", "Open and in progress"],
            ["resolved", "Resolved"],
          ] as const
        ).map(([v, label]) => (
          <Link
            key={v}
            href={v === "active" ? "/exceptions/queue" : "/exceptions/queue?view=resolved"}
            aria-current={v === view ? "page" : undefined}
            className={cn("rounded-lg px-3 py-1.5 text-sm", v === view ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}
          >
            {label}
          </Link>
        ))}
      </nav>
    <ExceptionsQueue
      resolvedView={view === "resolved"}
      // Remount when the deep link or view changes, so the grid picks up the new filters.
      key={`${view}${JSON.stringify(initialFilters)}`}
      rows={rows}
      locale={organization.settings.locale}
      timeZone={organization.settings.timeZone}
      owners={[...new Set(rows.flatMap((r) => (r.owner ? [r.owner.name] : [])))].sort()}
      members={members}
      canAct={canAct}
      initialFilters={initialFilters}
    />
    </>
  );
}
