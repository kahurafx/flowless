import { notFound } from "next/navigation";
import { connection } from "next/server";
import { navFor } from "@/components/shell/nav";
import { assetIdFrom, attentionOf, buildAssetRows, filterAssetRows, summariseDmas, type AssetFilters, type RegisterKind } from "@/lib/gis-view";
import type { NodeDto, PipeDto, StructureDto } from "./gis";
import { listPeople, nameOf } from "./people";
import { getApi, requireModule } from "./session";

/*
 * Data for the GIS list screens (G-01 to G-03, K-02): the asset register, asset and DMA pages, tiers
 * and subnetworks. Every function needs GIS licensed and `gis:read`, else not found. Everything is
 * read from the live network (main) through the existing GIS procedures; nothing here reads another
 * module's tables.
 */

type Api = Awaited<ReturnType<typeof getApi>>["api"];
export type ConditionLogDto = Awaited<ReturnType<Api["gis"]["logs"]["conditionHistory"]>>[number];
export type ValveLogDto = Awaited<ReturnType<Api["gis"]["logs"]["valveHistory"]>>[number];
export type AlertDto = Awaited<ReturnType<Api["gis"]["reports"]["alerts"]>>[number];

/** The register shows at most this many rows; filters narrow it (the network can hold tens of thousands of assets). */
export const REGISTER_LIMIT = 500;

const frame = (session: Awaited<ReturnType<typeof requireModule>>) => ({
  locale: session.organization.settings.locale,
  timeZone: session.organization.settings.timeZone,
  can: {
    edit: session.access.permissions.includes("gis:edit"),
    remove: session.access.permissions.includes("gis:delete"),
    post: session.access.permissions.includes("gis:post"),
    configure: session.access.permissions.includes("gis:configure"),
  },
});

/** Pages the member could open from here (by licence and permission, as the sidebar decides). */
const linksFor = (session: Awaited<ReturnType<typeof requireModule>>) => {
  const hrefs = new Set(navFor(session.organization.entitlements, session.access.permissions, session.access.scope).map((i) => i.href));
  return { nrw: hrefs.has("/nrw"), areas: hrefs.has("/settings/areas") };
};

export async function getAssetRegister(filters: AssetFilters) {
  const [session] = await Promise.all([requireModule("gis", "gis:read"), connection()]);
  const { api } = await getApi();
  const [nodes, pipes, structures, dmas, connections, alerts] = await Promise.all([
    api.gis.nodes.list(),
    api.gis.pipes.list(),
    api.gis.structures.list(),
    api.gis.dmas.list(),
    api.gis.connections.list(),
    // The card is a courtesy: the register works without it.
    api.gis.reports.alerts().catch(() => [] as AlertDto[]),
  ]);
  const all = buildAssetRows({ nodes, pipes, structures, dmas, connections });
  const matching = filterAssetRows(all, filters);
  return {
    rows: matching.slice(0, REGISTER_LIMIT),
    matching: matching.length,
    total: all.length,
    dmaOptions: [...dmas].sort((a, b) => a.name.localeCompare(b.name)).map((d) => ({ value: d.id, label: d.name })),
    attention: attentionOf(all),
    boundaryAlerts: alerts.filter((a) => a.kind === "dma_boundary"),
    ...frame(session),
  };
}

export type AssetRegister = Awaited<ReturnType<typeof getAssetRegister>>;

type Version = { versionId: string; branch: string; isHead: boolean; isDeleted: boolean; createdAt: Date; createdByUserId: string | null; summary: string };

export async function getAssetPage(rawId: string) {
  const [session] = await Promise.all([requireModule("gis", "gis:read"), connection()]);
  const id = assetIdFrom(rawId);
  if (!id) notFound();
  const { api } = await getApi();
  const [node, pipe, structure] = await Promise.all([
    api.gis.nodes.byId({ id }).catch(() => null),
    api.gis.pipes.byId({ id }).catch(() => null),
    api.gis.structures.byId({ id }).catch(() => null),
  ]);
  const kind: RegisterKind | null = node ? "node" : pipe ? "pipe" : structure ? "structure" : null;
  if (!kind) notFound();
  const f = frame(session);
  const [people, conditions, valves, versions, impact, nodes, pipes, structures, dmas, connections] = await Promise.all([
    listPeople(),
    api.gis.logs.conditionHistory({ assetId: id, limit: 25 }).catch(() => [] as ConditionLogDto[]),
    node?.type === "valve" ? api.gis.logs.valveHistory({ valveId: id, limit: 25 }).catch(() => [] as ValveLogDto[]) : Promise.resolve([] as ValveLogDto[]),
    (kind === "node" ? api.gis.nodes.history({ id }) : kind === "pipe" ? api.gis.pipes.history({ id }) : api.gis.structures.history({ id })).catch(() => []),
    // Open jobs come from `deleteImpact` (the published interface the map's delete dialog uses); it needs gis:delete.
    f.can.remove
      ? (kind === "node" ? api.gis.nodes.deleteImpact({ id }) : kind === "pipe" ? api.gis.pipes.deleteImpact({ id }) : api.gis.structures.deleteImpact({ id })).catch(() => null)
      : Promise.resolve(null),
    api.gis.nodes.list(),
    api.gis.pipes.list(),
    api.gis.structures.list(),
    api.gis.dmas.list(),
    api.gis.connections.list(),
  ]);
  const row = buildAssetRows({ nodes, pipes, structures, dmas, connections }).find((r) => r.id === id);
  const who = (userId: string | null) => nameOf(people, userId);

  const describe = (v: Record<string, unknown>): string => {
    const parts: string[] = [];
    if (typeof v.name === "string") parts.push(v.name);
    if (typeof v.diameterMm === "number") parts.push(`${v.diameterMm} mm ${String(v.material ?? "")}`.trim());
    if (typeof v.condition === "string") parts.push(`condition ${v.condition}`);
    if (typeof v.isOpen === "boolean") parts.push(v.isOpen ? "open" : "closed");
    return parts.join(", ");
  };
  const versionRows: Version[] = (versions as (Version & Record<string, unknown>)[]).map((v) => ({
    versionId: v.versionId,
    branch: v.branch,
    isHead: v.isHead,
    isDeleted: v.isDeleted,
    createdAt: v.createdAt,
    createdByUserId: v.createdByUserId,
    summary: v.isDeleted ? "Deleted" : describe(v),
  }));

  return {
    id,
    kind,
    node: node as NodeDto | null,
    pipe: pipe as PipeDto | null,
    structure: structure as StructureDto | null,
    row: row ?? null,
    houses: kind === "structure" ? nodes.filter((n) => n.structureId === id).map((n) => ({ id: n.id, name: n.name })) : [],
    pipeEnds: pipe ? [pipe.fromNodeId, pipe.toNodeId].map((nid) => ({ id: nid, name: nodes.find((n) => n.id === nid)?.name ?? "A node" })) : [],
    conditions: conditions.map((c) => ({ ...c, by: who(c.recordedByUserId) })),
    valves: valves.map((v) => ({ ...v, by: who(v.changedByUserId) })),
    versions: versionRows.map((v) => ({ ...v, by: who(v.createdByUserId) })),
    /** Null when the member may not ask (needs gis:delete) or the read failed; the page says so. */
    openJobs: impact ? impact.openJobs : null,
    ...f,
  };
}

export type AssetPage = Awaited<ReturnType<typeof getAssetPage>>;

export async function getDmaList() {
  const [session] = await Promise.all([requireModule("gis", "gis:read"), connection()]);
  const { api } = await getApi();
  const [nodes, pipes, dmas, connections, tiers, areas] = await Promise.all([
    api.gis.nodes.list(),
    api.gis.pipes.list(),
    api.gis.dmas.list(),
    api.gis.connections.list(),
    api.gis.tiers.list(),
    api.hierarchy.areas(),
  ]);
  const mapped = new Set(dmas.map((d) => d.id));
  return {
    rows: summariseDmas({ dmas, nodes, pipes, connections }).map((d) => ({ ...d, tierName: tiers.find((t) => t.id === d.tierId)?.name ?? null })),
    /** Kernel DMAs with no map data yet (K-02): to be drawn on the map. */
    undrawn: areas.filter((a) => a.level === "dma" && !a.archivedAt && !mapped.has(a.id)).map((a) => ({ id: a.id, name: a.name })),
    links: linksFor(session),
    ...frame(session),
  };
}

export async function getDmaPage(rawId: string) {
  const [session] = await Promise.all([requireModule("gis", "gis:read"), connection()]);
  const id = assetIdFrom(rawId);
  if (!id) notFound();
  const { api } = await getApi();
  const dma = await api.gis.dmas.byId({ id }).catch(() => null);
  if (!dma) notFound();
  const [nodes, pipes, connections, tiers, analysis, history, people] = await Promise.all([
    api.gis.nodes.list(),
    api.gis.pipes.list(),
    api.gis.connections.list(),
    api.gis.tiers.list(),
    // Throws when there is no inlet meter: the page then says so.
    api.gis.dmas.analysis({ id }).catch(() => null),
    api.gis.dmas.history({ id }).catch(() => []),
    listPeople(),
  ]);
  const summary = summariseDmas({ dmas: [dma], nodes, pipes, connections })[0]!;
  const nameOfNode = (nid: string) => nodes.find((n) => n.id === nid)?.name ?? "A node";
  return {
    dma: { id: dma.id, name: dma.name, color: dma.color },
    summary,
    tierName: tiers.find((t) => t.id === dma.tierId)?.name ?? null,
    valves: dma.boundaryValveIds.map((vid) => {
      const n = nodes.find((x) => x.id === vid);
      return { id: vid, name: nameOfNode(vid), state: n ? (n.isOpen === null ? "unknown" : n.isOpen ? "open" : "closed") : "unknown" };
    }),
    analysis: analysis
      ? {
          sealed: analysis.sealed,
          outsideBoundary: analysis.outsideBoundary.map(nameOfNode),
          insideNotTraced: analysis.insideNotTraced.map(nameOfNode),
          openBoundaryValves: analysis.openBoundaryValveIds.map(nameOfNode),
        }
      : null,
    versions: history.map((h) => ({ versionId: h.versionId, branch: h.branch, isHead: h.isHead, createdAt: h.createdAt, by: nameOf(people, h.createdByUserId), valves: h.boundaryValveIds.length })),
    links: linksFor(session),
    ...frame(session),
  };
}

export type DmaPage = Awaited<ReturnType<typeof getDmaPage>>;

export async function getTiersPage() {
  const [session] = await Promise.all([requireModule("gis", "gis:read"), connection()]);
  const { api } = await getApi();
  const [tiers, subnetworks, nodes, dmas] = await Promise.all([api.gis.tiers.list(), api.gis.subnetworks.list(), api.gis.nodes.list(), api.gis.dmas.list()]);
  const controllers = ["reservoir", "pumping_station", "valve", "meter"];
  return {
    tiers: tiers.map((t) => ({ ...t, subnetworks: subnetworks.filter((s) => s.tierId === t.id).length, dmas: dmas.filter((d) => d.tierId === t.id).length })),
    subnetworks: subnetworks.map((s) => ({ ...s, tierName: tiers.find((t) => t.id === s.tierId)?.name ?? null, controllerName: nodes.find((n) => n.id === s.controllerNodeId)?.name ?? null })),
    controllerChoices: nodes.filter((n) => controllers.includes(n.type)).map((n) => ({ id: n.id, label: `${n.name} (${n.type.replaceAll("_", " ")})` })),
    ...frame(session),
  };
}
