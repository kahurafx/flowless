import type { DataDrivenPropertyValueSpecification, LayerSpecification } from "maplibre-gl";
import type { NodeType } from "@flowless/shared-types";
import { EMPTY } from "./geojson";
import { CONDITION_HEX, CONNECTION_HEX, DELETED_HEX, DRAFT_HEX, NODE_RADIUS, NODE_STROKE, NODE_TYPES, SELECTED_HEX, STRUCTURE_HEX, TRACE_ORIGIN } from "./map-config";

/*
 * Every custom source and layer the network map adds on top of the basemap, in one ordered list.
 * A style change (theme switch, basemap fallback) wipes them all, so `restoreLayers` re-adds whatever
 * is missing, and is safe to call any number of times.
 */

/** Sources, in the order they are added. */
export const SOURCE_IDS = ["dmas", "draft-fill", "draft-line", "draft-points", "pipes", "deleted", "trace", "structures", "connections", "nodes", "selected"] as const;

export const conditionColor = ["match", ["get", "condition"], ...Object.entries(CONDITION_HEX).flatMap(([k, v]) => (k === "unknown" ? [] : [k, v])), CONDITION_HEX.unknown] as unknown as DataDrivenPropertyValueSpecification<string>;
const radius = (extra: number, fallback: number) =>
  ["match", ["get", "type"], ...NODE_TYPES.flatMap((t: NodeType) => [t, NODE_RADIUS[t] + extra]), fallback] as unknown as DataDrivenPropertyValueSpecification<number>;

/** Bottom to top: areas, lines, the trace, structures and connections, nodes, then selection and drawing handles. */
export const LAYER_SPECS: readonly LayerSpecification[] = [
  { id: "dmas-fill", type: "fill", source: "dmas", paint: { "fill-color": ["get", "color"], "fill-opacity": 0.08 } },
  { id: "dmas-line", type: "line", source: "dmas", paint: { "line-color": ["get", "color"], "line-width": 1 } },
  { id: "draft-fill", type: "fill", source: "draft-fill", paint: { "fill-color": DRAFT_HEX, "fill-opacity": 0.15 } },
  { id: "selected-line", type: "line", source: "selected", filter: ["==", ["geometry-type"], "LineString"], layout: { "line-cap": "round" }, paint: { "line-color": SELECTED_HEX, "line-width": 9, "line-opacity": 0.8 } },
  {
    id: "pipes-line",
    type: "line",
    source: "pipes",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-width": ["interpolate", ["linear"], ["get", "diameterMm"], 100, 2.5, 400, 5.5], "line-color": conditionColor },
  },
  {
    // Subnetwork mode only (hidden otherwise): a white dash over every second subnetwork's pipes, so colour is not the only cue.
    id: "pipes-subnet-dash",
    type: "line",
    source: "pipes",
    filter: ["==", ["get", "dashed"], true],
    layout: { visibility: "none", "line-cap": "butt" },
    paint: { "line-color": "#ffffff", "line-width": 1.5, "line-dasharray": [2, 3] },
  },
  {
    id: "deleted-line",
    type: "line",
    source: "deleted",
    filter: ["==", ["geometry-type"], "LineString"],
    layout: { visibility: "none", "line-cap": "butt" },
    paint: { "line-color": DELETED_HEX, "line-width": 3, "line-dasharray": [1.5, 1.5] },
  },
  {
    id: "trace-pipes",
    type: "line",
    source: "trace",
    filter: ["==", ["geometry-type"], "LineString"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["get", "diameterMm"], 100, 4.5, 400, 8] },
  },
  { id: "draft-line", type: "line", source: "draft-line", paint: { "line-color": DRAFT_HEX, "line-width": 2.5, "line-dasharray": [2, 1] } },
  { id: "structures-circle", type: "circle", source: "structures", paint: { "circle-radius": 6, "circle-color": "#ffffff", "circle-stroke-color": STRUCTURE_HEX, "circle-stroke-width": 2.5 } },
  {
    id: "connections-circle",
    type: "circle",
    source: "connections",
    layout: { visibility: "none" },
    paint: { "circle-radius": 3.5, "circle-color": CONNECTION_HEX.normal, "circle-stroke-color": NODE_STROKE, "circle-stroke-width": 1 },
  },
  {
    id: "deleted-circle",
    type: "circle",
    source: "deleted",
    filter: ["==", ["geometry-type"], "Point"],
    layout: { visibility: "none" },
    paint: { "circle-radius": 6, "circle-color": "#ffffff", "circle-opacity": 0.6, "circle-stroke-color": DELETED_HEX, "circle-stroke-width": 2.5 },
  },
  {
    id: "nodes-circle",
    type: "circle",
    source: "nodes",
    paint: { "circle-radius": radius(0, 5), "circle-color": conditionColor, "circle-stroke-width": 1.5, "circle-stroke-color": NODE_STROKE, "circle-opacity": 1 },
  },
  {
    id: "trace-nodes",
    type: "circle",
    source: "trace",
    filter: ["==", ["geometry-type"], "Point"],
    paint: {
      "circle-radius": radius(1, 6),
      "circle-color": ["get", "color"],
      "circle-stroke-color": ["case", ["boolean", ["get", "origin"], false], TRACE_ORIGIN, NODE_STROKE],
      "circle-stroke-width": ["case", ["boolean", ["get", "origin"], false], 3.5, 1.5],
    },
  },
  { id: "selected-point", type: "circle", source: "selected", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 13, "circle-color": SELECTED_HEX, "circle-opacity": 0.25, "circle-stroke-color": SELECTED_HEX, "circle-stroke-width": 2.5 } },
  { id: "draft-points", type: "circle", source: "draft-points", paint: { "circle-radius": 5, "circle-color": DRAFT_HEX, "circle-stroke-color": NODE_STROKE, "circle-stroke-width": 2 } },
];

/** The part of a MapLibre map `restoreLayers` uses, so it can be tested without WebGL. */
export interface LayerHost {
  getSource(id: string): unknown;
  addSource(id: string, spec: { type: "geojson"; data: typeof EMPTY }): unknown;
  getLayer(id: string): unknown;
  addLayer(spec: LayerSpecification): unknown;
}

/** Adds every missing source, then every missing layer, in order. Idempotent. */
export function restoreLayers(map: LayerHost): void {
  for (const id of SOURCE_IDS) if (!map.getSource(id)) map.addSource(id, { type: "geojson", data: EMPTY });
  for (const spec of LAYER_SPECS) if (!map.getLayer(spec.id)) map.addLayer(spec);
}
