import Link from "next/link";
import { Suspense } from "react";
import { FINAL_BILL_RECOMMENDATIONS, FINAL_BILL_RECOMMENDATION_LABELS } from "@flowless/shared-types";
import { ListFilters } from "@/components/list-filters";
import { PageLinks } from "@/components/collections/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { getFinalBillReview } from "@/data/final-bill-review";
import { REVIEW_REASONS, REVIEW_REASON_LABELS, REVIEW_STATUSES, REVIEW_STATUS_LABELS, reviewHref } from "@/lib/final-bill-review-view";
import { ReviewTable } from "./review-table";

export const metadata = { title: "Final bill review" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// B-12: the month-open review of the period's disconnections and the final bills waiting to be issued or skipped.
export default function FinalBillsPage({ searchParams }: PageProps<"/collections/final-bills">) {
  return (
    <>
      <PageHeader
        title="Final bill review"
        description="At the start of a billing cycle, check last month's disconnections before their final bills are made. Each row says what is known (the final dial and reading, disputes, claims, the meter, a reconnection since) and what to do. Issue the ones that are ready, give a dial to the ones that need one, and skip the ones that should not be billed."
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Review searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Review({ searchParams }: { searchParams: PageProps<"/collections/final-bills">["searchParams"] }) {
  const params = await searchParams;
  const data = await getFinalBillReview({ period: one(params.period), status: one(params.status), reason: one(params.reason), recommendation: one(params.recommendation), cursor: one(params.cursor) });
  const keep = { status: data.status ?? undefined, reason: data.reason ?? undefined, recommendation: data.recommendation ?? undefined };
  if (data.forbidden) {
    return <p className="rounded-lg bg-muted p-3 text-sm">This screen shows billing facts, so it needs the permission to read billing. Ask an administrator for it.</p>;
  }
  const ready = data.rows.filter((r) => r.recommendation === "ready" && r.pending?.status === "pending").length;
  const waiting = data.rows.filter((r) => r.pending?.status === "pending").length;
  const missing = [!data.checked.metering && "Metering", !data.checked.inventory && "Inventory", !data.checked.workOrders && "Work Orders"].filter(Boolean);
  return (
    <>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <form method="get" action="/collections/final-bills" className="flex flex-wrap items-end gap-2">
          {Object.entries(keep).map(([k, v]) => (v ? <input key={k} type="hidden" name={k} value={v} /> : null))}
          <div className="grid gap-1">
            <Label htmlFor="period">Month of the disconnections</Label>
            <Input id="period" name="period" type="month" defaultValue={data.period} required className="w-44" />
          </div>
          <Button type="submit" variant="outline">
            Show month
          </Button>
        </form>
        <Link href="/settings/billing" className="text-sm text-primary hover:underline">
          Final bill timing (Billing settings)
        </Link>
        <Link href="/exceptions/queue?type=FINAL_BILL_PENDING" className="text-sm text-primary hover:underline">
          Pending final bills in the exception queue
        </Link>
      </div>
      <ListFilters
        filters={[
          { param: "status", label: "Any state", options: REVIEW_STATUSES.map((value) => ({ value, label: REVIEW_STATUS_LABELS[value] })) },
          { param: "reason", label: "Any reason it waited", options: REVIEW_REASONS.map((value) => ({ value, label: REVIEW_REASON_LABELS[value] })) },
          { param: "recommendation", label: "Any advice", options: FINAL_BILL_RECOMMENDATIONS.map((value) => ({ value, label: FINAL_BILL_RECOMMENDATION_LABELS[value] })) },
        ]}
      />
      <p className="mb-3 text-sm text-muted-foreground" aria-live="polite">
        {data.rows.length} disconnection{data.rows.length === 1 ? "" : "s"} shown for {data.period}: {waiting} waiting, {ready} ready to issue.
        {data.nextCursor ? " There are more on the next page." : ""}
      </p>
      {missing.length > 0 && <p className="mb-3 rounded-lg bg-muted p-3 text-sm">{missing.join(", ")} {missing.length === 1 ? "is" : "are"} not licensed here, so {missing.length === 1 ? "its" : "their"} facts are not checked. The review works without {missing.length === 1 ? "it" : "them"}.</p>}
      <ReviewTable rows={data.rows} frame={{ currency: data.currency, locale: data.locale, timeZone: data.timeZone, canRun: data.can.run, people: data.people, checked: data.checked }} />
      <PageLinks previous={null} next={data.nextCursor ? reviewHref({ period: data.period, ...keep, cursor: data.nextCursor }) : null} />
    </>
  );
}
