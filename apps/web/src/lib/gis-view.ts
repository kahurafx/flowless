import { ASSET_CONDITIONS, NODE_TYPES, type AssetCondition } from "@flowless/shared-types";
import { assetActions } from "@/app/(staff)/map/map-view";
import { dmaOnly } from "@/app/(staff)/map/map-modes";
import { conditionLabel, materialLabel, NODE_TYPE_SINGULAR } from "@/app/(staff)/map/map-config";
import type { ConnectionDto, DmaDto, NodeDto, PipeDto, StructureDto } from "@/data/gis";
import { formatWhen } from "./dates";

/*
 * Pure helpers for the GIS list screens (G-01 to G-03): the asset register, the DMA list and the
 * gating of the actions on the asset page. No I/O, so the loaders and the pages stay thin.
 */

/** A stored value in a branch review as people read it; a moment is shown as the organization's day. */
export function showBranchValue(value: unknown, { locale, timeZone }: { locale: string; timeZone: string }): string {
  if (value === null || value === undefined) return "none";
  if (typeof value === "string") return value.replaceAll("_", " ");
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return formatWhen(value, locale, timeZone, "date");
  if (Array.isArray(value)) return value.every((p) => p && typeof p === "object" && "lat" in p) ? `${value.length} points` : value.length > 3 ? `${value.length} items` : JSON.stringify(value);
  if (typeof value === "object" && "lat" in value && "lng" in value) return `${Number(value.lat).toFixed(5)}, ${Number(value.lng).toFixed(5)}`;
  const text = JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

export type RegisterKind = "node" | "pipe" | "structure";

/** One line of the asset register, whatever the asset is. */
export interface AssetRow {
  id: string;
  kind: RegisterKind;
  /** A node type, "pipe" or "structure": the value of the type filter. */
  typeKey: string;
  typeLabel: string;
  name: string;
  /** What else is worth a glance: a pipe's length, a valve's state, a structure's kind. */
  detail: string;
  condition: AssetCondition;
  /** Pipes carry no inspection date in the network view, so the column says "not tracked" for them. */
  inspectionTracked: boolean;
  lastInspectedAt: Date | null;
  dmaId: string | null;
  dmaName: string | null;
}

export const TYPE_FILTER_OPTIONS = [
  ...NODE_TYPES.map((t) => ({ value: t as string, label: NODE_TYPE_SINGULAR[t] })),
  { value: "pipe", label: "Pipe" },
  { value: "structure", label: "Structure" },
];
export const CONDITION_FILTER_OPTIONS = ASSET_CONDITIONS.map((c) => ({ value: c as string, label: conditionLabel[c] }));
export const NO_DMA = "none";

export const pipeName = (p: Pick<PipeDto, "diameterMm" | "material">) => `${p.diameterMm} mm ${materialLabel[p.material] ?? p.material} pipe`;
const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1).replaceAll("_", " ") : s);

/**
 * Which DMA each asset sits in, by the same `dmaMembership` the server's analysis and the map's
 * "show only" use (`dmaOnly`). A DMA with no inlet meter has no members. Where two DMAs claim the
 * same asset the first in name order wins, so every asset has one DMA in the register.
 */
export function assignDmas(dmas: readonly DmaDto[], nodes: readonly NodeDto[], pipes: readonly PipeDto[], connections: readonly ConnectionDto[]) {
  const byNode = new Map<string, DmaDto>();
  const byPipe = new Map<string, DmaDto>();
  const byStructure = new Map<string, DmaDto>();
  const counts = new Map<string, { nodes: number; pipes: number; structures: number; connections: number; lengthM: number }>();
  const pipeLength = new Map(pipes.map((p) => [p.id, p.lengthM]));
  for (const d of [...dmas].sort((a, b) => a.name.localeCompare(b.name))) {
    const members = dmaOnly(d, nodes, pipes, connections);
    const c = { nodes: 0, pipes: 0, structures: 0, connections: members?.connectionIds.length ?? 0, lengthM: 0 };
    for (const id of members?.nodeIds ?? []) {
      if (byNode.has(id)) continue;
      byNode.set(id, d);
      c.nodes++;
    }
    for (const id of members?.pipeIds ?? []) {
      if (byPipe.has(id)) continue;
      byPipe.set(id, d);
      c.pipes++;
      c.lengthM += pipeLength.get(id) ?? 0;
    }
    for (const id of members?.structureIds ?? []) {
      if (byStructure.has(id)) continue;
      byStructure.set(id, d);
      c.structures++;
    }
    counts.set(d.id, c);
  }
  return { byNode, byPipe, byStructure, counts };
}

export function buildAssetRows(input: { nodes: readonly NodeDto[]; pipes: readonly PipeDto[]; structures: readonly StructureDto[]; dmas: readonly DmaDto[]; connections: readonly ConnectionDto[] }): AssetRow[] {
  const { nodes, pipes, structures, dmas, connections } = input;
  const at = assignDmas(dmas, nodes, pipes, connections);
  const dma = (d: DmaDto | undefined) => ({ dmaId: d?.id ?? null, dmaName: d?.name ?? null });
  return [
    ...nodes.map<AssetRow>((n) => ({
      id: n.id,
      kind: "node",
      typeKey: n.type,
      typeLabel: NODE_TYPE_SINGULAR[n.type],
      name: n.name,
      detail: n.type === "valve" ? (n.isOpen === null ? "State unknown" : n.isOpen ? "Open" : "Closed") : "",
      condition: n.condition,
      inspectionTracked: true,
      lastInspectedAt: n.lastInspectedAt,
      ...dma(at.byNode.get(n.id)),
    })),
    ...pipes.map<AssetRow>((p) => ({
      id: p.id,
      kind: "pipe",
      typeKey: "pipe",
      typeLabel: "Pipe",
      name: pipeName(p),
      detail: `${Math.round(p.lengthM)} m`,
      condition: p.condition,
      inspectionTracked: false,
      lastInspectedAt: null,
      ...dma(at.byPipe.get(p.id)),
    })),
    ...structures.map<AssetRow>((s) => ({
      id: s.id,
      kind: "structure",
      typeKey: "structure",
      typeLabel: "Structure",
      name: s.name,
      detail: cap(s.type),
      condition: s.condition,
      inspectionTracked: true,
      lastInspectedAt: s.lastInspectedAt,
      ...dma(at.byStructure.get(s.id)),
    })),
  ].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.id.localeCompare(b.id));
}

export interface AssetFilters {
  type?: string | undefined;
  condition?: string | undefined;
  /** A DMA id, or `none` for assets outside every DMA. */
  dma?: string | undefined;
  q?: string | undefined;
}

export function filterAssetRows(rows: readonly AssetRow[], f: AssetFilters): AssetRow[] {
  const needle = f.q?.trim().toLowerCase();
  return rows.filter(
    (r) =>
      (!f.type || r.typeKey === f.type) &&
      (!f.condition || r.condition === f.condition) &&
      (!f.dma || (f.dma === NO_DMA ? r.dmaId === null : r.dmaId === f.dma)) &&
      (!needle || [r.name, r.typeLabel, r.detail, r.dmaName ?? ""].some((v) => v.toLowerCase().includes(needle))),
  );
}

/** What the "needing attention" card counts from the register itself: poor or critical, and never inspected. */
export function attentionOf(rows: readonly AssetRow[]) {
  const worst = rows.filter((r) => r.condition === "poor" || r.condition === "critical").sort((a, b) => (a.condition === b.condition ? 0 : a.condition === "critical" ? -1 : 1));
  const neverInspected = rows.filter((r) => r.inspectionTracked && r.lastInspectedAt === null);
  return { worst, neverInspected };
}

export interface DmaSummary {
  id: string;
  name: string;
  color: string;
  tierId: string;
  inletMeterId: string | null;
  inletMeterName: string | null;
  boundaryValves: number;
  hasInlet: boolean;
  nodes: number;
  pipes: number;
  structures: number;
  connections: number;
  lengthM: number;
}

export function summariseDmas(input: { dmas: readonly DmaDto[]; nodes: readonly NodeDto[]; pipes: readonly PipeDto[]; connections: readonly ConnectionDto[] }): DmaSummary[] {
  const { dmas, nodes, pipes, connections } = input;
  const { counts } = assignDmas(dmas, nodes, pipes, connections);
  const nodeName = new Map(nodes.map((n) => [n.id, n.name]));
  return [...dmas]
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .map((d) => {
      const c = counts.get(d.id) ?? { nodes: 0, pipes: 0, structures: 0, connections: 0, lengthM: 0 };
      return {
        id: d.id,
        name: d.name,
        color: d.color,
        tierId: d.tierId,
        inletMeterId: d.inletMeterId,
        inletMeterName: d.inletMeterId ? (nodeName.get(d.inletMeterId) ?? null) : null,
        boundaryValves: d.boundaryValveIds.length,
        hasInlet: d.inletMeterId !== null && nodeName.has(d.inletMeterId),
        ...c,
      };
    });
}

export const formatLength = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

/**
 * What the asset page may offer. The page edits the live network, which needs `gis:post`
 * (the map does the same on main); inspections need `gis:edit`, deletes `gis:delete`. The
 * procedures enforce all of it again.
 */
export function assetPageActions(input: { kind: RegisterKind; nodeType?: NodeDto["type"]; permissions: readonly string[] }) {
  const has = (p: string) => input.permissions.includes(p);
  return assetActions({ kind: input.kind, nodeType: input.nodeType, writable: has("gis:post"), canLog: has("gis:edit"), canDelete: has("gis:delete") });
}

/** The id from the address, or null when it is not a uuid (those ids are never looked up). */
export const assetIdFrom = (value: string): string | null => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value : null);

/** Where the map shows an asset: the map flies to it and opens its popup (`?asset=`); an unknown id shows the whole map. */
export const mapHrefFor = (assetId: string) => `/map?asset=${encodeURIComponent(assetId)}`;
