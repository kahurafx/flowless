import { dmaMembership, pointInRing, tracePipeIds, traceSubnetworkMembership } from "@flowless/network";
import type { DataDrivenPropertyValueSpecification } from "maplibre-gl";
import type { ConnectionDto, DeletedConnectionDto, DeletedNodeDto, DeletedPipeDto, DeletedStructureDto, DmaDto, NodeDto, PipeDto, StructureDto, SubnetworkDto } from "@/data/gis";
import type { LatLng } from "./geojson";
import { materialLabel, NODE_TYPE_SINGULAR, SUBNETWORK_NONE_HEX, SUBNETWORK_PALETTE, type DeletedView } from "./map-config";

/*
 * Pure logic behind the map's extra modes: colour by subnetwork, the deleted-assets view, showing one DMA
 * on its own, and finding an asset by name. No MapLibre, no React, so it is all tested without a browser.
 */

// ---- Subnetwork colour mode (G-03) ----

export interface SubnetworkEntry {
  id: string;
  name: string;
  color: string;
  /** Every second subnetwork is also drawn with a dash, so the legend and the map do not rely on colour alone. */
  dashed: boolean;
  nodeCount: number;
}
export interface SubnetworkAssignment {
  entries: SubnetworkEntry[];
  /** Node id to subnetwork id. A node reachable from several belongs to the first in name order. */
  nodes: ReadonlyMap<string, string>;
  /** A pipe belongs to a subnetwork when both its ends do (the same one). */
  pipes: ReadonlyMap<string, string>;
}

/** Membership is traced live on the map's own data, as the server does (`subnetworks.members`), never stored. */
export function assignSubnetworks(subnetworks: readonly SubnetworkDto[], nodes: readonly NodeDto[], pipes: readonly PipeDto[]): SubnetworkAssignment {
  const live = new Set(nodes.map((n) => n.id));
  const nodeOf = new Map<string, string>();
  const entries: SubnetworkEntry[] = [];
  [...subnetworks]
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .forEach((s, i) => {
      // A controller that is not on this branch's network has no members here.
      const members = live.has(s.controllerNodeId) ? traceSubnetworkMembership(s.controllerNodeId, nodes, pipes) : [];
      let count = 0;
      for (const m of members) {
        if (nodeOf.has(m.id)) continue;
        nodeOf.set(m.id, s.id);
        count++;
      }
      entries.push({ id: s.id, name: s.name, color: SUBNETWORK_PALETTE[i % SUBNETWORK_PALETTE.length]!, dashed: i % 2 === 1, nodeCount: count });
    });
  const pipeOf = new Map<string, string>();
  for (const p of pipes) {
    const a = nodeOf.get(p.fromNodeId);
    if (a && a === nodeOf.get(p.toNodeId)) pipeOf.set(p.id, a);
  }
  return { entries, nodes: nodeOf, pipes: pipeOf };
}

/** `match` on the `subnetworkId` feature property: each subnetwork its colour, anything else the neutral grey. */
export function subnetworkColorExpr(entries: readonly Pick<SubnetworkEntry, "id" | "color">[]): DataDrivenPropertyValueSpecification<string> {
  if (entries.length === 0) return SUBNETWORK_NONE_HEX;
  return ["match", ["get", "subnetworkId"], ...entries.flatMap((e) => [e.id, e.color]), SUBNETWORK_NONE_HEX] as unknown as DataDrivenPropertyValueSpecification<string>;
}

// ---- Deleted-assets view (G-01) ----

export interface DeletedAsset {
  kind: "node" | "pipe" | "structure" | "connection";
  id: string;
  title: string;
  /** "Valve", "Pipe", "Service connection". */
  subtitle: string;
  /** A point (the asset's own, or a pipe's middle vertex) for the popup and for flying to it. */
  at: LatLng;
  path: readonly LatLng[] | null;
  deletedAt: Date;
}

const middle = (path: readonly LatLng[]): LatLng => path[Math.floor(path.length / 2)] ?? { lat: 0, lng: 0 };

/** The four tombstone lists as one list, newest first. */
export function toDeletedAssets(input: {
  nodes: readonly DeletedNodeDto[];
  pipes: readonly DeletedPipeDto[];
  structures: readonly DeletedStructureDto[];
  connections: readonly DeletedConnectionDto[];
}): DeletedAsset[] {
  const all: DeletedAsset[] = [
    ...input.nodes.map((n): DeletedAsset => ({ kind: "node", id: n.id, title: n.name, subtitle: NODE_TYPE_SINGULAR[n.type], at: n.location, path: null, deletedAt: n.deletedAt })),
    ...input.pipes.map(
      (p): DeletedAsset => ({ kind: "pipe", id: p.id, title: `${p.diameterMm} mm ${materialLabel[p.material] ?? p.material} pipe`, subtitle: "Pipe", at: middle(p.path), path: p.path, deletedAt: p.deletedAt }),
    ),
    ...input.structures.map((s): DeletedAsset => ({ kind: "structure", id: s.id, title: s.name, subtitle: s.type, at: s.location, path: null, deletedAt: s.deletedAt })),
    ...input.connections.map((c): DeletedAsset => ({ kind: "connection", id: c.id, title: `Connection ${c.connectionNumber}`, subtitle: "Service connection", at: c.location, path: null, deletedAt: c.deletedAt })),
  ];
  return all.sort((a, b) => b.deletedAt.getTime() - a.deletedAt.getTime() || a.id.localeCompare(b.id));
}

/** What each mode draws. Deleted assets are separate map data, never part of the live network or its traces. */
export const showsLive = (view: DeletedView): boolean => view !== "only";
export const showsDeleted = (view: DeletedView): boolean => view !== "hide";
/** Traces run on the live network only, so they are off while only deleted assets are shown. */
export const tracesAvailable = (view: DeletedView): boolean => view !== "only";

/**
 * Restore undoes a delete on the live network (the procedure is main-only and needs `gis:delete`; main takes
 * edits only from members who may post). It is offered only when the map is on main, so the button never acts
 * on something other than what the map is showing.
 */
export function restoreAvailability(input: { branch: string; canDelete: boolean; canPost: boolean }): { available: boolean; reason: string | null } {
  if (!input.canDelete) return { available: false, reason: "You can't restore deleted assets." };
  if (input.branch !== "main") return { available: false, reason: "Restoring changes the live network: switch to the live network to restore." };
  if (!input.canPost) return { available: false, reason: "The live network is changed by members who can post." };
  return { available: true, reason: null };
}

/** Deleted assets inside a DMA's boundary (where the asset is; a pipe, at its middle). Others are hidden while one DMA is on its own. */
export const deletedInDma = (deleted: readonly DeletedAsset[], ring: readonly LatLng[]): DeletedAsset[] => deleted.filter((d) => pointInRing(d.at, ring));

// ---- Showing one DMA on its own (G-02) ----

export interface DmaOnly {
  dmaId: string;
  nodeIds: readonly string[];
  pipeIds: readonly string[];
  structureIds: readonly string[];
  connectionIds: readonly string[];
}

/**
 * What belongs to a DMA, by the same `dmaMembership` the server's analysis uses: its nodes, the pipes between them, the
 * structures housing a member node, and the connections on a member pipe. Null when the DMA has no inlet meter.
 */
export function dmaOnly(
  dma: Pick<DmaDto, "id" | "inletMeterId" | "ring" | "boundaryValveIds">,
  nodes: readonly NodeDto[],
  pipes: readonly PipeDto[],
  connections: readonly Pick<ConnectionDto, "id" | "pipeId">[],
): DmaOnly | null {
  if (!dma.inletMeterId) return null;
  const m = dmaMembership({ inletMeterId: dma.inletMeterId, ring: dma.ring, boundaryValveIds: dma.boundaryValveIds }, nodes, pipes);
  const members = new Set(m.memberIds);
  const pipeIds = tracePipeIds(m.memberIds, pipes);
  const onPipe = new Set(pipeIds);
  return {
    dmaId: dma.id,
    nodeIds: m.memberIds,
    pipeIds,
    structureIds: [...new Set(nodes.filter((n) => members.has(n.id) && n.structureId).map((n) => n.structureId!))],
    connectionIds: connections.filter((c) => c.pipeId && onPipe.has(c.pipeId)).map((c) => c.id),
  };
}

/** The address search with `dma` set or removed, keeping every other parameter (branch, job). */
export function withDmaParam(search: string, dmaId: string | null): string {
  const params = new URLSearchParams(search);
  if (dmaId) params.set("dma", dmaId);
  else params.delete("dma");
  const q = params.toString();
  return q ? `?${q}` : "";
}

// ---- Find asset (NF-42: a keyboard way to reach an asset without the canvas) ----

export interface FoundAsset {
  kind: "node" | "structure" | "connection";
  id: string;
  title: string;
  subtitle: string;
  at: LatLng;
}

/** An asset reached by `?asset=<id>`: like a found one, and also a pipe (which has no name to search by). */
export interface LinkedAsset extends Omit<FoundAsset, "kind"> {
  kind: FoundAsset["kind"] | "pipe";
}

/** The asset with this id on the loaded network, or null for an unknown id (the whole map then shows). A pipe is placed at its middle vertex. */
export function findAssetById(
  id: string | null,
  data: { nodes: readonly NodeDto[]; pipes: readonly PipeDto[]; structures: readonly StructureDto[]; connections: readonly ConnectionDto[] },
): LinkedAsset | null {
  if (!id) return null;
  const pipe = data.pipes.find((p) => p.id === id);
  if (pipe && pipe.path.length > 0) return { kind: "pipe", id, title: "Pipe", subtitle: "Pipe", at: middle(pipe.path) };
  return allAssets(data).find((a) => a.id === id) ?? null;
}

type Findable = { nodes: readonly NodeDto[]; structures: readonly StructureDto[]; connections: readonly ConnectionDto[] };

const allAssets = (data: Findable): FoundAsset[] => [
  ...data.nodes.map((n): FoundAsset => ({ kind: "node", id: n.id, title: n.name, subtitle: NODE_TYPE_SINGULAR[n.type], at: n.location })),
  ...data.structures.map((s): FoundAsset => ({ kind: "structure", id: s.id, title: s.name, subtitle: s.type, at: s.location })),
  ...data.connections.map((c): FoundAsset => ({ kind: "connection", id: c.id, title: `Connection ${c.connectionNumber}`, subtitle: "Service connection", at: c.location })),
];

/** Nodes, structures and connections whose name or number contains the text; names starting with it come first. */
export function findAssets(query: string, data: Findable, limit = 8): FoundAsset[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const all = allAssets(data);
  const starts = (a: FoundAsset) => Number(a.title.toLowerCase().startsWith(q));
  return all
    .filter((a) => a.title.toLowerCase().includes(q))
    .sort((a, b) => starts(b) - starts(a) || a.title.localeCompare(b.title))
    .slice(0, limit);
}
