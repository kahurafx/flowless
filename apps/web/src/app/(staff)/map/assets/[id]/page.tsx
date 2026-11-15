import { ArrowLeftIcon, MapPinnedIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { ConditionMark } from "@/components/gis/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getAssetPage, type AssetPage } from "@/data/gis-network";
import { formatWhen } from "@/lib/dates";
import { mapHrefFor } from "@/lib/gis-view";
import { materialLabel } from "../../map-config";
import { AssetActions } from "./asset-actions";

export const metadata = { title: "Asset" };

// G-01 to G-03: one asset's facts, inspections and versions, with the map's own actions where the member may use them.
export default function AssetPageRoute({ params }: PageProps<"/map/assets/[id]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/map/assets" />}>
        <ArrowLeftIcon />
        Asset register
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Asset params={params} />
      </Suspense>
    </>
  );
}

const Fact = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="grid gap-0.5">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="text-sm break-words">{children}</dd>
  </div>
);

async function Asset({ params }: { params: PageProps<"/map/assets/[id]">["params"] }) {
  const { id } = await params;
  const d = await getAssetPage(id);
  const { node, pipe, structure, row } = d;
  const when = (v: Date) => formatWhen(v, d.locale, d.timeZone);
  const title = node?.name ?? structure?.name ?? (pipe ? `${pipe.diameterMm} mm ${materialLabel[pipe.material] ?? pipe.material} pipe` : "Asset");
  const condition = (node ?? pipe ?? structure)!.condition;
  const permissions = [d.can.edit && "gis:edit", d.can.remove && "gis:delete", d.can.post && "gis:post"].filter((p): p is string => !!p);
  return (
    <div className="grid gap-6">
      <PageHeader
        eyebrow={row?.typeLabel ?? "Asset"}
        title={title}
        description={row?.dmaName ? `In ${row.dmaName}.` : "Not inside any DMA."}
        actions={
          <Button variant="outline" render={<Link href={mapHrefFor(row?.dmaId ?? null)} />}>
            <MapPinnedIcon />
            On the map
          </Button>
        }
      />
      <section aria-labelledby="facts" className="rounded-xl border bg-card p-4">
        <h2 id="facts" className="mb-3 text-base font-semibold">
          Details
        </h2>
        <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Fact label="Condition">
            <ConditionMark value={condition} />
          </Fact>
          {node?.type === "valve" && <Fact label="Valve state">{node.isOpen === null ? "Unknown" : node.isOpen ? "Open" : "Closed"}</Fact>}
          {(node || structure) && (
            <Fact label="Last inspected">
              <span className="tabular">{(node ?? structure)!.lastInspectedAt ? formatWhen((node ?? structure)!.lastInspectedAt!, d.locale, d.timeZone, "date") : "Never"}</span>
            </Fact>
          )}
          {(node || structure) && (
            <Fact label="Installed">
              <span className="tabular">{(node ?? structure)!.installedAt ? formatWhen((node ?? structure)!.installedAt!, d.locale, d.timeZone, "date") : "Not recorded"}</span>
            </Fact>
          )}
          {node && (
            <Fact label="Position">
              <span className="tabular">
                {node.location.lat.toFixed(5)}, {node.location.lng.toFixed(5)}
              </span>
            </Fact>
          )}
          {structure && (
            <Fact label="Position">
              <span className="tabular">
                {structure.location.lat.toFixed(5)}, {structure.location.lng.toFixed(5)}
              </span>
            </Fact>
          )}
          {pipe && (
            <>
              <Fact label="Material">{materialLabel[pipe.material] ?? pipe.material}</Fact>
              <Fact label="Diameter">
                <span className="tabular">{pipe.diameterMm} mm</span>
              </Fact>
              <Fact label="Length">
                <span className="tabular">{Math.round(pipe.lengthM)} m</span>
              </Fact>
              <Fact label="Runs between">
                {d.pipeEnds.map((e, i) => (
                  <span key={e.id}>
                    {i > 0 && " to "}
                    <Link href={`/map/assets/${e.id}`} className="text-primary hover:underline">
                      {e.name}
                    </Link>
                  </span>
                ))}
              </Fact>
            </>
          )}
          {structure && (
            <Fact label="Houses">
              {d.houses.length === 0
                ? "Nothing mapped"
                : d.houses.map((h, i) => (
                    <span key={h.id}>
                      {i > 0 && ", "}
                      <Link href={`/map/assets/${h.id}`} className="text-primary hover:underline">
                        {h.name}
                      </Link>
                    </span>
                  ))}
            </Fact>
          )}
        </dl>
        {(d.can.edit || d.can.post || d.can.remove) && (
          <div className="mt-4 border-t pt-4">
            <AssetActions node={node} pipe={pipe} structure={structure} permissions={permissions} />
            {!d.can.post && <p className="mt-2 text-xs text-muted-foreground">Changing the live network needs permission to post. You can record inspections; ask a colleague who can post, or edit on your own field branch from the map.</p>}
          </div>
        )}
      </section>

      <Work d={d} />

      <section aria-labelledby="inspections">
        <h2 id="inspections" className="mb-2 text-base font-semibold">
          Inspections
        </h2>
        <Log
          caption="Condition inspections, newest first"
          empty="No inspection has been recorded."
          head={["When", "Condition", "By", "Note"]}
          rows={d.conditions.map((c) => [
            <span key="w" className="tabular whitespace-nowrap">{when(c.recordedAt)}</span>,
            <ConditionMark key="c" value={c.condition} />,
            c.by ?? "Unknown",
            <span key="n">
              {c.note ?? <span className="text-muted-foreground">No note</span>}
              {c.branch.startsWith("wo-") && <Badge variant="secondary" className="ml-2">Recorded on a job</Badge>}
            </span>,
          ])}
        />
      </section>

      {node?.type === "valve" && (
        <section aria-labelledby="valve-log">
          <h2 id="valve-log" className="mb-2 text-base font-semibold">
            Valve operations
          </h2>
          <Log
            caption="Valve operations, newest first"
            empty="No operation has been recorded."
            head={["When", "Now", "By", "Note"]}
            rows={d.valves.map((v) => [
              <span key="w" className="tabular whitespace-nowrap">{when(v.changedAt)}</span>,
              v.isOpen ? "Open" : "Closed",
              v.by ?? "Unknown",
              v.note ?? <span key="n" className="text-muted-foreground">No note</span>,
            ])}
          />
        </section>
      )}

      <section aria-labelledby="versions">
        <h2 id="versions" className="mb-1 text-base font-semibold">
          Version history
        </h2>
        <p className="mb-2 text-sm text-muted-foreground">Every change is kept as a new version, on the live network or on a branch. Nothing is overwritten.</p>
        <Log
          caption="Versions of this asset, newest first"
          empty="No versions."
          head={["When", "Where", "By", "What it said"]}
          rows={d.versions.map((v) => [
            <span key="w" className="tabular whitespace-nowrap">{when(v.createdAt)}</span>,
            <span key="b">
              {v.branch === "main" ? "Live network" : v.branch}
              {v.isHead && v.branch === "main" && <Badge variant="success" className="ml-2">Current</Badge>}
            </span>,
            v.by ?? "Unknown",
            v.summary || "-",
          ])}
        />
      </section>
    </div>
  );
}

/** Linked work: the open jobs on this asset, from the delete check (the published interface the map uses). */
function Work({ d }: { d: AssetPage }) {
  return (
    <section aria-labelledby="work">
      <h2 id="work" className="mb-2 text-base font-semibold">
        Open work on this asset
      </h2>
      {d.openJobs === null ? (
        <p className="text-sm text-muted-foreground">Open jobs are shown to members who may delete assets, because that is where the network checks for them. You can find jobs under Work orders.</p>
      ) : d.openJobs.length === 0 ? (
        <p className="text-sm text-muted-foreground">No open job refers to it.</p>
      ) : (
        <ul className="grid gap-1 text-sm">
          {d.openJobs.map((j) => (
            <li key={j.code}>
              <span className="font-mono text-xs">{j.code}</span> {j.title}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Log({ caption, head, rows, empty }: { caption: string; head: string[]; rows: React.ReactNode[][]; empty: string }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card" role="region" aria-label={caption} tabIndex={0}>
      <Table>
        <caption className="sr-only">{caption}</caption>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            {head.map((h) => (
              <TableHead key={h} scope="col">
                {h}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 ? (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={head.length} className="h-16 text-center text-muted-foreground">
                {empty}
              </TableCell>
            </TableRow>
          ) : (
            rows.map((cells, i) => (
              <TableRow key={i}>
                {cells.map((c, j) => (
                  <TableCell key={j}>{c}</TableCell>
                ))}
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}
