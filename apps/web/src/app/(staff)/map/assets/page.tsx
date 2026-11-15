import { AlertTriangleIcon, MapPinnedIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { ConditionMark } from "@/components/gis/badges";
import { ListFilters } from "@/components/list-filters";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getAssetRegister, REGISTER_LIMIT, type AssetRegister } from "@/data/gis-network";
import { formatWhen } from "@/lib/dates";
import { CONDITION_FILTER_OPTIONS, mapHrefFor, NO_DMA, TYPE_FILTER_OPTIONS } from "@/lib/gis-view";

export const metadata = { title: "Asset register" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// G-01 to G-03: every node, structure and pipe of the live network in one list, with the DMA each sits in.
export default function AssetRegisterPage({ searchParams }: PageProps<"/map/assets">) {
  return (
    <>
      <PageHeader
        title="Asset register"
        description="Every node, structure and pipe on the live network, with its condition, when it was last inspected and the DMA it sits in. Open one for its history, or find it on the map."
        actions={
          <Button variant="outline" render={<Link href="/map" />}>
            <MapPinnedIcon />
            Network map
          </Button>
        }
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Register searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Register({ searchParams }: { searchParams: PageProps<"/map/assets">["searchParams"] }) {
  const p = await searchParams;
  const d = await getAssetRegister({ type: one(p.type), condition: one(p.condition), dma: one(p.dma), q: one(p.q) });
  return (
    <div className="grid gap-4">
      <Attention d={d} />
      <ListFilters
        search={{ placeholder: "Search by name" }}
        filters={[
          { param: "type", label: "Any type", options: TYPE_FILTER_OPTIONS },
          { param: "condition", label: "Any condition", options: CONDITION_FILTER_OPTIONS },
          { param: "dma", label: "Any DMA", options: [...d.dmaOptions, { value: NO_DMA, label: "Outside every DMA" }] },
        ]}
      />
      <p className="text-sm text-muted-foreground tabular" aria-live="polite">
        {d.matching === d.total ? `${d.total} assets` : `${d.matching} of ${d.total} assets match`}
        {d.matching > REGISTER_LIMIT && `. Showing the first ${REGISTER_LIMIT}; narrow the filters to see the rest.`}
      </p>
      <div className="overflow-x-auto rounded-xl border bg-card" role="region" aria-label="Asset register" tabIndex={0}>
        <Table>
          <caption className="sr-only">Assets of the live network</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Asset</TableHead>
              <TableHead scope="col">Type</TableHead>
              <TableHead scope="col">Condition</TableHead>
              <TableHead scope="col">Last inspected</TableHead>
              <TableHead scope="col">DMA</TableHead>
              <TableHead scope="col">
                <span className="sr-only">Map</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  No assets match. Clear a filter, or add assets on the network map.
                </TableCell>
              </TableRow>
            ) : (
              d.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>
                    <Link href={`/map/assets/${r.id}`} className="font-medium text-primary hover:underline">
                      {r.name}
                    </Link>
                    {r.detail && <span className="block text-xs text-muted-foreground tabular">{r.detail}</span>}
                  </TableCell>
                  <TableCell>{r.typeLabel}</TableCell>
                  <TableCell>
                    <ConditionMark value={r.condition} />
                  </TableCell>
                  <TableCell className="tabular whitespace-nowrap">
                    {!r.inspectionTracked ? (
                      <span className="text-muted-foreground">Not tracked</span>
                    ) : r.lastInspectedAt ? (
                      formatWhen(r.lastInspectedAt, d.locale, d.timeZone, "date")
                    ) : (
                      <span className="text-muted-foreground">Never</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {r.dmaId ? (
                      <Link href={`/map/dmas/${r.dmaId}`} className="hover:underline">
                        {r.dmaName}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">None</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <Link href={mapHrefFor(r.dmaId)} className="text-sm text-primary hover:underline">
                      On the map<span className="sr-only">: {r.name}</span>
                    </Link>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

/** Poor and critical assets, DMAs whose boundary is not sealed, and what was never inspected. */
function Attention({ d }: { d: AssetRegister }) {
  const { worst, neverInspected } = d.attention;
  if (worst.length === 0 && neverInspected.length === 0 && d.boundaryAlerts.length === 0) return null;
  return (
    <section aria-labelledby="attention-title" className="rounded-xl border bg-card p-4">
      <h2 id="attention-title" className="mb-2 flex items-center gap-2 text-base font-semibold">
        <AlertTriangleIcon className="size-4 text-warning" aria-hidden />
        Assets needing attention
      </h2>
      <ul className="grid gap-1 text-sm">
        {worst.slice(0, 5).map((r) => (
          <li key={r.id}>
            <Link href={`/map/assets/${r.id}`} className="font-medium text-primary hover:underline">
              {r.name}
            </Link>{" "}
            <span className="text-muted-foreground">
              ({r.typeLabel.toLowerCase()}) is <ConditionMark value={r.condition} />
            </span>
          </li>
        ))}
        {worst.length > 5 && (
          <li className="text-muted-foreground">
            <Link href="/map/assets?condition=poor" className="hover:underline">
              {worst.length - 5} more poor or critical (filter by condition)
            </Link>
          </li>
        )}
        {d.boundaryAlerts.map((a) => (
          <li key={a.id}>
            <Link href={`/map/dmas/${a.subjectId}`} className="font-medium text-primary hover:underline">
              {a.title}
            </Link>
          </li>
        ))}
        {neverInspected.length > 0 && <li className="text-muted-foreground tabular">{neverInspected.length} nodes and structures have never been inspected.</li>}
      </ul>
    </section>
  );
}
