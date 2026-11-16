import {
  BASEMAP_STYLE_DARK,
  BASEMAP_STYLE_LIGHT,
  MAP_CONNECTION_HEX,
  MAP_NODE_RADIUS,
  MAP_NODE_STROKE,
  MAP_TRACE_HEX,
  MAP_TRACE_ORIGIN,
  MAP_WARNING_HEX,
  NODE_TYPES,
} from "@flowless/shared-types";
import { CONDITION_HEX } from "./format";

/**
 * The map's look, shared with the web map through `@flowless/shared-types` (map.ts): condition
 * colours, node sizes by type, the CARTO basemap styles. Only the subnetwork palette and the
 * selection halo are the phone's own.
 */
export const LIGHT_STYLE = BASEMAP_STYLE_LIGHT;
export const DARK_STYLE = BASEMAP_STYLE_DARK;
export const NODE_RADIUS = MAP_NODE_RADIUS;
/** Same palette as the web's subnetwork colour mode. */
export const SUBNETWORK_PALETTE = ["#2563eb", "#c026d3", "#0d9488", "#ea580c", "#7c3aed", "#ca8a04", "#0891b2", "#be185d", "#4d7c0f", "#475569"] as const;
export const SUBNETWORK_FALLBACK = "#94a3b8";
/** A failed pipe, or a DMA's leaking boundary. */
export const WARNING_RED = MAP_WARNING_HEX;
/** A directional trace's result, one colour per direction. */
export const TRACE_HEX = MAP_TRACE_HEX;
export const CONNECTION_HEX = MAP_CONNECTION_HEX;
/** The ring round the node a trace started from. */
export const TRACE_ORIGIN = MAP_TRACE_ORIGIN;
export const NODE_STROKE = MAP_NODE_STROKE;
/** Selection halo: the brand blue (#2563EB) and its darker edge. */
export const SELECTION_FILL = "#2563eb";
export const SELECTION_STROKE = "#1d4ed8";

type Expr = unknown[];

export const conditionColorExpr: Expr = [
  "match",
  ["get", "condition"],
  "good",
  CONDITION_HEX.good,
  "fair",
  CONDITION_HEX.fair,
  "poor",
  CONDITION_HEX.poor,
  "critical",
  CONDITION_HEX.critical,
  CONDITION_HEX.unknown,
];

export function subnetworkColorExpr(colorById: Record<string, string>): Expr | string {
  const entries = Object.entries(colorById);
  return entries.length ? ["match", ["get", "id"], ...entries.flatMap(([id, color]) => [id, color]), SUBNETWORK_FALLBACK] : SUBNETWORK_FALLBACK;
}

/** The web sizes were set for a mouse. On a phone they grow with zoom so they stay tappable and legible. */
const zoomScaled = (value: unknown): Expr => ["interpolate", ["linear"], ["zoom"], 12, ["*", 0.6, value], 18, ["*", 1.7, value]];

export const nodeRadiusExpr: Expr = zoomScaled(["match", ["get", "type"], ...NODE_TYPES.flatMap((t) => [t, NODE_RADIUS[t]]), 5]);
export const pipeWidthExpr: Expr = zoomScaled(["interpolate", ["linear"], ["get", "diameterMm"], 100, 2, 400, 5]);
export const haloRadiusExpr: Expr = zoomScaled(15);
export const valveDotRadiusExpr: Expr = zoomScaled(2.4);
