import { MapPinnedIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { DmaSwatch } from "@/components/gis/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getDmaList } from "@/data/gis-network";
import { formatLength } from "@/lib/gis-view";

export const metadata = { title: "DMAs" };

// G-02, K-02: the district metered areas drawn on the network. A DMA is a kernel area; this is its map data.
export default function DmasPage() {
  return (
    <>
      <PageHeader
        title="DMAs"
        description="Each district metered area as drawn on the network: its inlet meter, boundary valves and what the network traces say belongs inside it. The areas themselves are kept under Areas and routes."
        actions={
          <Button variant="outline" render={<Link href="/map" />}>
            <MapPinnedIcon />
            Network map
          </Button>
        }
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Dmas />
      </Suspense>
    </>
  );
}

async function Dmas() {
  const d = await getDmaList();
  return (
    <div className="grid gap-6">
      <div className="overflow-x-auto rounded-xl border bg-card" role="region" aria-label="DMAs" tabIndex={0}>
        <Table>
          <caption className="sr-only">DMAs drawn on the network</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">DMA</TableHead>
              <TableHead scope="col">Tier</TableHead>
              <TableHead scope="col">Inlet meter</TableHead>
              <TableHead scope="col" className="text-right">Boundary valves</TableHead>
              <TableHead scope="col" className="text-right">Nodes</TableHead>
              <TableHead scope="col" className="text-right">Pipes</TableHead>
              <TableHead scope="col" className="text-right">Length</TableHead>
              <TableHead scope="col">
                <span className="sr-only">Map</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={8} className="h-24 text-center text-muted-foreground">
                  No DMA has been drawn yet. Draw one on the network map.
                </TableCell>
              </TableRow>
            ) : (
              d.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>
                    <span className="flex items-center gap-2">
                      <DmaSwatch color={r.color} />
                      <Link href={`/map/dmas/${r.id}`} className="font-medium text-primary hover:underline">
                        {r.name}
                      </Link>
                    </span>
                  </TableCell>
                  <TableCell>{r.tierName ?? "-"}</TableCell>
                  <TableCell>{r.inletMeterName ?? <span className="text-muted-foreground">None set</span>}</TableCell>
                  <TableCell className="text-right tabular">{r.boundaryValves}</TableCell>
                  <TableCell className="text-right tabular">{r.hasInlet ? r.nodes : "-"}</TableCell>
                  <TableCell className="text-right tabular">{r.hasInlet ? r.pipes : "-"}</TableCell>
                  <TableCell className="text-right tabular">{r.hasInlet ? formatLength(r.lengthM) : "-"}</TableCell>
                  <TableCell>
                    <Link href={`/map?dma=${r.id}`} className="text-sm whitespace-nowrap text-primary hover:underline">
                      Isolate on map<span className="sr-only">: {r.name}</span>
                    </Link>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {d.undrawn.length > 0 && (
        <section aria-labelledby="undrawn" className="rounded-xl border bg-card p-4">
          <h2 id="undrawn" className="mb-1 text-base font-semibold">
            Areas with no boundary yet
          </h2>
          <p className="mb-2 text-sm text-muted-foreground">
            These DMAs exist in the hierarchy but have not been drawn. Draw each on the <Link href="/map" className="text-primary hover:underline">network map</Link>
            {d.links.areas && (
              <>
                {" "}
                or see the hierarchy under <Link href="/settings/areas" className="text-primary hover:underline">Areas and routes</Link>
              </>
            )}
            .
          </p>
          <ul className="flex flex-wrap gap-2 text-sm">
            {d.undrawn.map((u) => (
              <li key={u.id} className="rounded-md bg-muted px-2 py-1">
                {u.name}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
