import { Suspense } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { branchFrom, getNetworkMap } from "@/data/gis";
import { MapLoader } from "./map-loader";

export const metadata = { title: "Network map" };

// G-01 to G-03: the network of one branch (the live network, a job's, or your own), with edit tools that save.
// Full-bleed: the staff layout drops its padding for `data-full-bleed`, and the map fills the viewport under the 3.5rem header.
export default function MapPage({ searchParams }: PageProps<"/map">) {
  return (
    <div data-full-bleed className="relative h-[calc(100dvh-3.5rem)] min-h-96">
      <Suspense fallback={<Skeleton className="size-full rounded-none" />}>
        <NetworkMapView searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

async function NetworkMapView({ searchParams }: { searchParams: PageProps<"/map">["searchParams"] }) {
  const params = await searchParams;
  const job = typeof params.job === "string" ? params.job : undefined;
  const dma = typeof params.dma === "string" ? params.dma : undefined;
  const asset = typeof params.asset === "string" ? params.asset : undefined;
  return <MapLoader data={await getNetworkMap({ branch: branchFrom(params.branch), jobId: job, dmaId: dma, assetId: asset })} />;
}
