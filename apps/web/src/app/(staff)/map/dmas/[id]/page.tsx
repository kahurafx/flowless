import { ArrowLeftIcon, MapPinnedIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { DmaSwatch } from "@/components/gis/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getDmaPage } from "@/data/gis-network";
import { formatWhen } from "@/lib/dates";
import { formatLength } from "@/lib/gis-view";

export const metadata = { title: "DMA" };

// G-02, K-02: one DMA's map data, what traces from its inlet, and where to go next.
export default function DmaPageRoute({ params }: PageProps<"/map/dmas/[id]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/map/dmas" />}>
        <ArrowLeftIcon />
        DMAs
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Dma params={params} />
      </Suspense>
    </>
  );
}

const Stat = ({ label, value }: { label: string; value: string }) => (
  <div className="rounded-xl border bg-card p-4">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="mt-1 text-2xl font-semibold tabular">{value}</dd>
  </div>
);

async function Dma({ params }: { params: PageProps<"/map/dmas/[id]">["params"] }) {
  const { id } = await params;
  const d = await getDmaPage(id);
  const { summary: s, analysis } = d;
  return (
    <div className="grid gap-6">
      <PageHeader
        eyebrow="DMA"
        title={d.dma.name}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <DmaSwatch color={d.dma.color} />
            {d.tierName ? `Tier: ${d.tierName}. ` : ""}Inlet meter: {s.inletMeterName ?? "none set"}.
          </span>
        }
        actions={
          <Button variant="outline" render={<Link href={`/map?dma=${d.dma.id}`} />}>
            <MapPinnedIcon />
            Isolate on map
          </Button>
        }
      />

      {s.hasInlet ? (
        <dl className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          <Stat label="Nodes" value={String(s.nodes)} />
          <Stat label="Pipes" value={String(s.pipes)} />
          <Stat label="Structures" value={String(s.structures)} />
          <Stat label="Connections" value={String(s.connections)} />
          <Stat label="Pipe length" value={formatLength(s.lengthM)} />
        </dl>
      ) : (
        <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">This DMA has no inlet meter on the network, so nothing can be traced into it. Set one on the map.</p>
      )}

      <section aria-labelledby="seal" className="rounded-xl border bg-card p-4">
        <h2 id="seal" className="mb-2 flex items-center gap-2 text-base font-semibold">
          Boundary check
          {analysis && <Badge variant={analysis.sealed ? "success" : "warning"}>{analysis.sealed ? "Sealed" : "Not sealed"}</Badge>}
        </h2>
        {!analysis ? (
          <p className="text-sm text-muted-foreground">No check is possible without an inlet meter that is part of the network.</p>
        ) : (
          <ul className="grid gap-1 text-sm">
            <li>{analysis.openBoundaryValves.length === 0 ? "Every boundary valve is confirmed closed." : `Not confirmed closed: ${analysis.openBoundaryValves.join(", ")}.`}</li>
            <li>{analysis.outsideBoundary.length === 0 ? "Everything the inlet feeds is inside the drawn boundary." : `Fed by the inlet but outside the boundary: ${analysis.outsideBoundary.join(", ")}.`}</li>
            <li>{analysis.insideNotTraced.length === 0 ? "Everything inside the boundary is reached from the inlet." : `Inside the boundary but not reached from the inlet: ${analysis.insideNotTraced.join(", ")}.`}</li>
          </ul>
        )}
      </section>

      <section aria-labelledby="valves">
        <h2 id="valves" className="mb-2 text-base font-semibold">
          Boundary valves
        </h2>
        <p className="mb-2 text-sm text-muted-foreground">The network records an inlet meter only; there is no outlet meter on a DMA here.</p>
        {d.valves.length === 0 ? (
          <p className="text-sm text-muted-foreground">No boundary valves are recorded.</p>
        ) : (
          <ul className="flex flex-wrap gap-2 text-sm">
            {d.valves.map((v) => (
              <li key={v.id} className="rounded-md border bg-card px-2 py-1">
                <Link href={`/map/assets/${v.id}`} className="text-primary hover:underline">
                  {v.name}
                </Link>{" "}
                <span className="text-muted-foreground">({v.state})</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="go">
        <h2 id="go" className="mb-2 text-base font-semibold">
          Related
        </h2>
        <ul className="grid gap-1 text-sm">
          <li>
            <Link href={`/map/assets?dma=${d.dma.id}`} className="text-primary hover:underline">
              Assets in this DMA
            </Link>
          </li>
          {d.links.nrw && (
            <li>
              <Link href={`/nrw/${d.dma.id}`} className="text-primary hover:underline">
                Water balance and non-revenue water
              </Link>
            </li>
          )}
          {d.links.areas && (
            <li>
              <Link href="/settings/areas" className="text-primary hover:underline">
                Areas and routes (the hierarchy this DMA belongs to)
              </Link>
            </li>
          )}
        </ul>
      </section>

      <section aria-labelledby="versions">
        <h2 id="versions" className="mb-2 text-base font-semibold">
          Version history
        </h2>
        <div className="overflow-x-auto rounded-xl border bg-card" role="region" aria-label="Versions of this DMA" tabIndex={0}>
          <Table>
            <caption className="sr-only">Versions of this DMA, newest first</caption>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead scope="col">When</TableHead>
                <TableHead scope="col">Where</TableHead>
                <TableHead scope="col">By</TableHead>
                <TableHead scope="col" className="text-right">Boundary valves</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.versions.map((v) => (
                <TableRow key={v.versionId}>
                  <TableCell className="tabular whitespace-nowrap">{formatWhen(v.createdAt, d.locale, d.timeZone)}</TableCell>
                  <TableCell>
                    {v.branch === "main" ? "Live network" : v.branch}
                    {v.isHead && v.branch === "main" && <Badge variant="success" className="ml-2">Current</Badge>}
                  </TableCell>
                  <TableCell>{v.by ?? "Unknown"}</TableCell>
                  <TableCell className="text-right tabular">{v.valves}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </section>
    </div>
  );
}
