import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getFallbackQueue } from "@/data/communications";
import { FALLBACK_ROUTE_LABELS, routeOf } from "@/lib/communications-view";
import { FallbackTable } from "./fallback-table";
import { PrintListButton } from "./fallback-actions";
import { FALLBACK_ROUTES } from "@flowless/shared-types";

export const metadata = { title: "Fallback queue" };

// N-04: notices that could not go by SMS, by the route they take instead.
export default function FallbackPage({ searchParams }: PageProps<"/communications/fallback">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Queue searchParams={searchParams} />
    </Suspense>
  );
}

async function Queue({ searchParams }: { searchParams: PageProps<"/communications/fallback">["searchParams"] }) {
  const params = await searchParams;
  const route = typeof params.route === "string" ? params.route : undefined;
  const d = await getFallbackQueue({ route, state: typeof params.state === "string" ? params.state : undefined });
  const chosen = routeOf(route);
  const href = (r: string | null, state = d.state) => `/communications/fallback?${new URLSearchParams({ ...(r ? { route: r } : {}), ...(state !== "open" ? { state } : {}) }).toString()}`;
  return (
    <>
      <PageHeader
        title="Fallback queue"
        description="Notices that could not go by SMS: no phone number, a placeholder number, an opt-out, an empty wallet or a failed delivery. Each is waiting on another way of reaching the customer. Mark entries done once handled; the print list is a CSV to print or hand to a technician."
        actions={d.can.send && chosen && <PrintListButton route={chosen} timeZone={d.timeZone} />}
      />
      <ul className="mb-4 flex flex-wrap gap-2" aria-label="Open entries per route">
        <li>
          <Link href={href(null)} className={`block rounded-lg border px-3 py-1.5 text-sm hover:bg-muted ${!chosen ? "bg-muted font-medium" : "bg-card"}`}>
            All routes
          </Link>
        </li>
        {FALLBACK_ROUTES.map((r) => (
          <li key={r}>
            <Link href={href(r)} className={`block rounded-lg border px-3 py-1.5 text-sm hover:bg-muted ${chosen === r ? "bg-muted font-medium" : "bg-card"}`}>
              {FALLBACK_ROUTE_LABELS[r]} <span className="tabular text-muted-foreground">{d.counts[r] ?? 0}</span>
            </Link>
          </li>
        ))}
      </ul>
      <p className="mb-3 flex gap-3 text-sm">
        {(["open", "resolved", "all"] as const).map((s) => (
          <Link key={s} href={href(route ?? null, s)} className={d.state === s ? "font-medium" : "text-primary hover:underline"}>
            {s === "open" ? "Open" : s === "resolved" ? "Handled" : "All"}
          </Link>
        ))}
      </p>
      <FallbackTable
        canResolve={d.can.send}
        locale={d.locale}
        timeZone={d.timeZone}
        nowIso={d.now.toISOString()}
        rows={d.entries.map((e) => ({ id: e.id, purpose: e.purpose, reason: e.reason, route: e.route, detail: e.detail || e.subjectRef, createdAt: e.createdAt.toISOString(), resolvedAt: e.resolvedAt?.toISOString() ?? null, resolution: e.resolution, messageId: e.messageId }))}
      />
    </>
  );
}
