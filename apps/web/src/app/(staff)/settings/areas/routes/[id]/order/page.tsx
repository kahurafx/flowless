import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { getWalkingOrder } from "@/data/walking-order";
import { OrderEditor } from "./order-editor";

export const metadata = { title: "Walking order" };

// U-02: the order readers walk a route. Round snapshots taken after a save use it; earlier snapshots keep theirs.
export default function WalkingOrderPage({ params }: PageProps<"/settings/areas/routes/[id]/order">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/settings/areas" />}>
        <ArrowLeftIcon />
        Areas and routes
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Order params={params} />
      </Suspense>
    </>
  );
}

async function Order({ params }: { params: PageProps<"/settings/areas/routes/[id]/order">["params"] }) {
  const { id } = await params;
  const d = await getWalkingOrder(id);
  return (
    <>
      <PageHeader
        eyebrow={d.route.code}
        title={`Walking order: ${d.route.name}`}
        description="The stops on this route in the order a reader walks them. Stops not yet numbered are listed last; saving numbers every stop shown. Only stops directly on this route are listed, not those on routes below it."
      />
      <div className="max-w-3xl">
        {d.namesSkipped && <p className="mb-3 rounded-lg bg-warning/10 p-3 text-sm">This route has many stops, so customer names are not shown.</p>}
        {d.points.length === 0 ? (
          <p className="rounded-xl border bg-card p-6 text-sm text-muted-foreground">No service point is directly on this route.</p>
        ) : (
          <OrderEditor routeId={d.route.id} points={d.points} canEdit={d.canEdit} />
        )}
      </div>
    </>
  );
}
