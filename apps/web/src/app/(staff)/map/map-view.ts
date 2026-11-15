import type { AssetCondition, NodeType } from "@flowless/shared-types";
import type { ConnectionDto, NodeDto, PipeDto, StructureDto } from "@/data/gis";
import type { LatLng } from "./geojson";
import { conditionLabel, materialLabel, NODE_TYPE_SINGULAR, type Tool } from "./map-config";

/** Pure view logic for the map's floating UI: what a popup says, what is offered, where links go. */

export type AssetKind = "node" | "pipe" | "structure" | "connection";
export interface AssetRef {
  kind: AssetKind;
  id: string;
}
export interface AssetData {
  nodes: readonly NodeDto[];
  pipes: readonly PipeDto[];
  structures: readonly StructureDto[];
  connections: readonly ConnectionDto[];
}

/** The actions an asset can offer, from what the member may do. Used by the popup and the details card. */
export interface AssetActions {
  /** Record an inspection: a log is always kept, so it needs only `gis:edit` (not a writable branch). */
  inspect: boolean;
  operate: boolean;
  edit: boolean;
  move: boolean;
  remove: boolean;
}

export function assetActions(input: { kind: AssetKind; nodeType?: NodeType; writable: boolean; canLog: boolean; canDelete: boolean }): AssetActions {
  const { kind, nodeType, writable, canLog, canDelete } = input;
  const editable = kind === "node" || kind === "pipe";
  return {
    inspect: canLog && kind !== "connection",
    operate: canLog && kind === "node" && nodeType === "valve",
    edit: writable && editable,
    move: writable && kind === "node",
    remove: writable && canDelete && editable,
  };
}

export interface AssetFacts {
  title: string;
  subtitle: string;
  condition: AssetCondition | null;
  nodeType?: NodeType;
  rows: { label: string; value: string }[];
  /** Where the asset sits, for anchoring a popup. Pipes are anchored where they were clicked. */
  at: LatLng | null;
}

/** What the popup shows for an asset, or null when it is not on this branch any more. */
export function assetFacts(ref: AssetRef, data: AssetData, formatDate: (d: Date | null) => string): AssetFacts | null {
  if (ref.kind === "node") {
    const n = data.nodes.find((x) => x.id === ref.id);
    if (!n) return null;
    const rows = [];
    if (n.type === "valve") rows.push({ label: "Valve state", value: n.isOpen === null ? "Unknown" : n.isOpen ? "Open" : "Closed" });
    rows.push({ label: "Last inspected", value: formatDate(n.lastInspectedAt) });
    return { title: n.name, subtitle: NODE_TYPE_SINGULAR[n.type], condition: n.condition, nodeType: n.type, rows, at: n.location };
  }
  if (ref.kind === "pipe") {
    const p = data.pipes.find((x) => x.id === ref.id);
    if (!p) return null;
    return {
      title: `${p.diameterMm} mm ${materialLabel[p.material] ?? p.material} pipe`,
      subtitle: "Pipe",
      condition: p.condition,
      rows: [{ label: "Length", value: `${Math.round(p.lengthM)} m` }],
      at: null,
    };
  }
  if (ref.kind === "structure") {
    const s = data.structures.find((x) => x.id === ref.id);
    if (!s) return null;
    return { title: s.name, subtitle: s.type, condition: s.condition, rows: [{ label: "Last inspected", value: formatDate(s.lastInspectedAt) }], at: s.location };
  }
  const c = data.connections.find((x) => x.id === ref.id);
  if (!c) return null;
  const pipe = data.pipes.find((x) => x.id === c.pipeId);
  return {
    title: `Connection ${c.connectionNumber}`,
    subtitle: "Service connection",
    condition: null,
    rows: [{ label: "Served by", value: pipe ? `${pipe.diameterMm} mm ${materialLabel[pipe.material] ?? pipe.material} pipe` : "Not linked to a pipe" }],
    at: c.location,
  };
}

/** "Valve · Fair" under the name. */
export const popupSubtitle = (facts: Pick<AssetFacts, "subtitle" | "condition">): string =>
  [facts.subtitle, facts.condition ? conditionLabel[facts.condition] : null].filter(Boolean).join(" · ");

export interface ToolState {
  enabled: boolean;
  /** Why it is off, in words; shown as a tooltip and read out. */
  reason: string | null;
}

/** The bottom toolbar: each tool, on or off with the reason. Select is always on. */
export function toolStates(input: { writable: boolean; why: string | null; selectedNodeId: string | null }): Record<Exclude<Tool, never>, ToolState> {
  const off = input.why ?? "You can't change the network on this branch.";
  const edit: ToolState = input.writable ? { enabled: true, reason: null } : { enabled: false, reason: off };
  return {
    select: { enabled: true, reason: null },
    "add-node": edit,
    "draw-pipe": edit,
    "move-node": !input.writable ? { enabled: false, reason: off } : input.selectedNodeId ? { enabled: true, reason: null } : { enabled: false, reason: "Select a node first, then choose Move." },
    "draw-dma": edit,
  };
}

/** Where the branch chooser sends you. A job's context is kept only when you stay on that job's branch. */
export function branchHref(next: string, job: { id: string; branch: string | null } | null): string {
  if (next === "main") return "/map";
  return `/map?branch=${encodeURIComponent(next)}${job && job.branch === next ? `&job=${job.id}` : ""}`;
}

/** Label for a branch in the chooser (job branches show the branch id after the job's name). */
export const branchOptionLabel = (c: { kind: "main" | "mine" | "job" | "other"; label: string; branch: string }): string =>
  c.kind === "main" || c.kind === "mine" || c.label === c.branch ? c.label : `${c.label} (${c.branch})`;
