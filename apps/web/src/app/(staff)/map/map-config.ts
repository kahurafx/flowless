import { MAP_CONDITION_HEX, MAP_CONNECTION_HEX, MAP_NODE_RADIUS, MAP_NODE_STROKE, MAP_TRACE_HEX, MAP_TRACE_ORIGIN, MAP_WARNING_HEX, NODE_TYPES, type AssetCondition, type NodeType } from "@flowless/shared-types";

/*
 * Map constants. MapLibre paints with literal colours (no CSS variables), so these are hex
 * values chosen to read on both the light and the dark basemap and to stay distinguishable
 * for common colour-vision differences (condition also changes line style in the legend).
 */

export const CONDITION_HEX: Record<AssetCondition, string> = MAP_CONDITION_HEX;

export const NODE_RADIUS: Record<NodeType, number> = MAP_NODE_RADIUS;
export const TRACE_HEX = MAP_TRACE_HEX;
export const TRACE_ORIGIN = MAP_TRACE_ORIGIN;
export const WARNING_HEX = MAP_WARNING_HEX;
export const CONNECTION_HEX = MAP_CONNECTION_HEX;
export const STRUCTURE_HEX = "#7c3aed";
/** Drawing in progress: the brand blue (#2563eb). The condition and status colours here are not brand accents. */
export const DRAFT_HEX = "#2563eb";
export const SELECTED_HEX = "#facc15";
export const NODE_STROKE = MAP_NODE_STROKE;
export const DMA_PALETTE = ["#3b82f6", "#a855f7", "#f59e0b", "#ec4899", "#10b981", "#64748b"] as const;

/**
 * Subnetwork colours (colour mode "Subnetwork"). Mid-tone, so they read on the light and the dark basemap, and
 * spread over hue and lightness. Colour is never the only cue: the legend lists names, and every second subnetwork
 * is also drawn with a white dash over its pipes (`dashed` in `assignSubnetworks`).
 */
export const SUBNETWORK_PALETTE = ["#2563eb", "#c026d3", "#0d9488", "#ea580c", "#7c3aed", "#ca8a04", "#0891b2", "#be185d", "#4d7c0f", "#475569"] as const;
export const SUBNETWORK_NONE_HEX = "#94a3b8";
/** Deleted assets: a dashed, hollow look so they never pass for live ones. */
export const DELETED_HEX = "#dc2626";

export type ColorMode = "condition" | "subnetwork";
export type DeletedView = "hide" | "show" | "only";

export const NODE_TYPE_LABEL: Record<NodeType, string> = {
  reservoir: "Reservoirs",
  pumping_station: "Pumping stations",
  valve: "Valves",
  junction: "Junctions",
  meter: "Meters",
  hydrant: "Hydrants",
};
export const NODE_TYPE_SINGULAR: Record<NodeType, string> = {
  reservoir: "Reservoir",
  pumping_station: "Pumping station",
  valve: "Valve",
  junction: "Junction",
  meter: "Meter",
  hydrant: "Hydrant",
};
export { NODE_TYPES };

export const conditionLabel: Record<AssetCondition, string> = { good: "Good", fair: "Fair", poor: "Poor", critical: "Critical", unknown: "Unknown" };
export const materialLabel: Record<string, string> = {
  pvc: "PVC",
  ductile_iron: "Ductile iron",
  hdpe: "HDPE",
  steel: "Steel",
  concrete: "Concrete",
  unknown: "Unknown",
};

export type TraceMode = "upstream" | "downstream" | "isolation";
export type Tool = "select" | "add-node" | "draw-pipe" | "move-node" | "draw-dma";
