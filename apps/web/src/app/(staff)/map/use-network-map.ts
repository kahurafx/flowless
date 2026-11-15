"use client";

import {
  Map as MapLibreMap,
  NavigationControl,
  ScaleControl,
  setWorkerUrl,
  type DataDrivenPropertyValueSpecification,
  type ExpressionSpecification,
  type FilterSpecification,
  type GeoJSONSource,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { NodeType } from "@flowless/shared-types";
import {
  boundsOf,
  connectionsGeoJSON,
  deletedGeoJSON,
  dmasGeoJSON,
  draftFillGeoJSON,
  draftLineGeoJSON,
  draftPointsGeoJSON,
  EMPTY,
  nodesGeoJSON,
  pipesGeoJSON,
  structuresGeoJSON,
  traceGeoJSON,
  type Collection,
  type LatLng,
  type SubnetworkTags,
  type TraceView,
} from "./geojson";
import { BASEMAP_CONFIG, FALLBACK_PAINT, styleFor, transformRequestFor } from "./basemap";
import { CONNECTION_HEX, NODE_STROKE, WARNING_HEX, type ColorMode, type DeletedView } from "./map-config";
import { conditionColor, restoreLayers } from "./map-layers";
import { showsDeleted, showsLive, subnetworkColorExpr, type DeletedAsset, type SubnetworkEntry } from "./map-modes";
import type { ConnectionDto, DmaDto, NodeDto, PipeDto, StructureDto } from "@/data/gis";

// The worker ships as a file next to the page (next.config.ts copies it to /public/maplibre), because
// bundling it breaks under Turbopack.
setWorkerUrl("/maplibre/maplibre-gl-worker.mjs");

export type FeatureKind = "node" | "pipe" | "structure" | "connection" | "dma" | "deleted";
export interface MapClick {
  feature: { kind: FeatureKind; id: string } | null;
  point: LatLng;
}

/** The layers a click can land on, nearest the viewer first. */
const CLICK_LAYERS: [string, FeatureKind][] = [
  ["nodes-circle", "node"],
  ["structures-circle", "structure"],
  ["connections-circle", "connection"],
  ["pipes-line", "pipe"],
  ["deleted-circle", "deleted"],
  ["deleted-line", "deleted"],
  ["dmas-fill", "dma"],
];

export interface MapState {
  dark: boolean;
  nodes: readonly NodeDto[];
  pipes: readonly PipeDto[];
  structures: readonly StructureDto[];
  connections: readonly ConnectionDto[];
  dmas: readonly DmaDto[];
  visibleTypes: ReadonlySet<NodeType>;
  showStructures: boolean;
  showConnections: boolean;
  /** One DMA shown on its own: the nodes and pipes that belong to it. Null shows everything. */
  isolated: { dmaId: string; nodeIds: readonly string[]; pipeIds: readonly string[]; structureIds: readonly string[]; connectionIds: readonly string[] } | null;
  colorMode: ColorMode;
  /** Membership and legend entries for the subnetwork colour mode. */
  subnetworks: { tags: SubnetworkTags; entries: readonly SubnetworkEntry[] };
  deletedView: DeletedView;
  /** Deleted assets to draw (already limited to the isolated DMA, if any). */
  deleted: readonly DeletedAsset[];
  selectedDmaId: string | null;
  trace: TraceView | null;
  /** Nodes to emphasise (a trace or a DMA's members) and nodes to flag (valves to close, strays). */
  emphasis: { ids: readonly string[]; warningIds: readonly string[] } | null;
  affectedConnectionIds: readonly string[];
  selected: { kind: FeatureKind; id: string } | null;
  drawing: { kind: "pipe" | "dma"; points: readonly LatLng[] } | null;
  crosshair: boolean;
  /** Changes when the view should move to `fit` (a trace result, a DMA, a branch). */
  fit: { key: string; points: readonly LatLng[]; maxZoom?: number } | null;
}

const setData = (map: MapLibreMap, id: string, data: Collection) => (map.getSource(id) as GeoJSONSource | undefined)?.setData(data as unknown as Parameters<GeoJSONSource["setData"]>[0]);

function nodeFilter(types: ReadonlySet<NodeType>, isolatedIds: readonly string[] | null): FilterSpecification {
  const byType: ExpressionSpecification = types.size
    ? ["in", ["get", "type"], ["literal", [...types]]]
    : ["==", ["get", "type"], "__none__"];
  return isolatedIds ? ["all", byType, ["in", ["get", "id"], ["literal", [...isolatedIds]]]] : byType;
}

const SELECTED_NONE = "__none__";
const styleKey = (dark: boolean, fallback: boolean) => `${fallback ? "fallback" : "configured"}:${dark ? "dark" : "light"}`;

/**
 * Owns the MapLibre instance for the network map: creates it once, adds the layers, and pushes the
 * state into sources, filters and paint properties. It decides nothing: every click is reported to
 * `onClick` with what was under it, and the component above decides what the tool in use does.
 */
export function useNetworkMap(container: RefObject<HTMLDivElement | null>, state: MapState, onClick: (click: MapClick) => void, center: LatLng) {
  const mapRef = useRef<MapLibreMap | null>(null);
  const [ready, setReady] = useState(false);
  // The latest handler, so the map's one click listener never goes stale.
  const clickRef = useRef(onClick);
  const stateRef = useRef(state);
  useEffect(() => {
    clickRef.current = onClick;
    stateRef.current = state;
  });

  // Which basemap is on screen: the configured style, or the OSM raster once that has failed to load.
  const fallbackRef = useRef(false);
  const styleReadyRef = useRef(false);
  const appliedRef = useRef<string>("");
  const dark = state.dark;
  const reduceMotion = useRef(false);

  useEffect(() => {
    if (!container.current || mapRef.current) return;
    reduceMotion.current = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const initialDark = stateRef.current.dark;
    appliedRef.current = styleKey(initialDark, false);
    const map = new MapLibreMap({
      container: container.current,
      style: styleFor(BASEMAP_CONFIG, initialDark, false),
      transformRequest: transformRequestFor(BASEMAP_CONFIG),
      center: [center.lng, center.lat],
      zoom: 15,
      // The default attribution control: expanded on a wide map, an "i" button under 640 px, as the basemap terms allow.
      attributionControl: {},
      // Rotation is not useful on a network map and makes touch panning harder.
      dragRotate: false,
      touchPitch: false,
    });
    map.touchZoomRotate.disableRotation();
    // The top corners belong to the floating cards.
    map.addControl(new NavigationControl({ showCompass: false }), "bottom-right");
    map.addControl(new ScaleControl({ unit: "metric" }), "bottom-left");
    mapRef.current = map;

    // Fires for the first style, every theme change and the fallback: one path restores our layers.
    map.on("style.load", () => {
      styleReadyRef.current = true;
      restoreLayers(map);
      if (map.getLayer("basemap")) {
        const paint = FALLBACK_PAINT[stateRef.current.dark ? "dark" : "light"];
        for (const [k, v] of Object.entries(paint)) map.setPaintProperty("basemap", k as "raster-opacity", v);
      }
      setReady(true);
    });
    // A style that cannot be fetched fires an error with no source (a tile error names its source).
    map.on("error", (e) => {
      if (styleReadyRef.current || fallbackRef.current || (e as { sourceId?: string }).sourceId) return;
      fallbackRef.current = true;
      appliedRef.current = styleKey(stateRef.current.dark, true);
      map.setStyle(styleFor(BASEMAP_CONFIG, stateRef.current.dark, true), { diff: false });
    });
    map.on("click", (e) => {
      // A fingertip is wider than a mouse pointer.
      const slop = window.matchMedia("(pointer: coarse)").matches ? 14 : 7;
      const box: [[number, number], [number, number]] = [
        [e.point.x - slop, e.point.y - slop],
        [e.point.x + slop, e.point.y + slop],
      ];
      let feature: MapClick["feature"] = null;
      for (const [layer, kind] of CLICK_LAYERS) {
        if (!map.getLayer(layer) || map.getLayoutProperty(layer, "visibility") === "none") continue;
        const hit = map.queryRenderedFeatures(box, { layers: [layer] })[0];
        const id = hit?.properties?.id as string | undefined;
        if (id) {
          feature = { kind, id };
          break;
        }
      }
      clickRef.current({ feature, point: { lat: e.lngLat.lat, lng: e.lngLat.lng } });
    });
    return () => {
      map.remove();
      mapRef.current = null;
      styleReadyRef.current = false;
      setReady(false);
    };
    // The map is created once; `center` is only its starting point.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [container]);

  // Theme change: swap the style (a full swap, so `style.load` fires), then `style.load` restores
  // the layers and `ready` makes every effect below push its data, filters and paint again.
  useEffect(() => {
    const map = mapRef.current;
    const key = styleKey(dark, fallbackRef.current);
    if (!map || !styleReadyRef.current || appliedRef.current === key) return;
    appliedRef.current = key;
    styleReadyRef.current = false;
    setReady(false);
    map.setStyle(styleFor(BASEMAP_CONFIG, dark, fallbackRef.current), { diff: false });
  }, [dark]);

  const { nodes, pipes, structures, connections, dmas, subnetworks, deleted } = state;

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    setData(map, "nodes", nodesGeoJSON(nodes, subnetworks.tags));
    setData(map, "pipes", pipesGeoJSON(pipes, subnetworks.tags));
    setData(map, "structures", structuresGeoJSON(structures));
    setData(map, "connections", connectionsGeoJSON(connections));
    setData(map, "dmas", dmasGeoJSON(dmas));
  }, [nodes, pipes, structures, connections, dmas, subnetworks, ready]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    setData(map, "deleted", deletedGeoJSON(deleted));
  }, [deleted, ready]);

  const { visibleTypes, isolated, showStructures, showConnections, selectedDmaId, colorMode, deletedView } = state;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const live = showsLive(deletedView);
    const vis = (on: boolean) => (on ? "visible" : "none");
    const idIn = (ids: readonly string[]): FilterSpecification => ["in", ["get", "id"], ["literal", [...ids]]];
    map.setFilter("nodes-circle", nodeFilter(visibleTypes, isolated?.nodeIds ?? null));
    map.setFilter("pipes-line", isolated ? idIn(isolated.pipeIds) : null);
    map.setFilter("structures-circle", isolated ? idIn(isolated.structureIds) : null);
    map.setFilter("connections-circle", isolated ? idIn(isolated.connectionIds) : null);
    const dmaFilter: FilterSpecification | null = isolated ? ["==", ["get", "id"], isolated.dmaId] : null;
    map.setFilter("dmas-fill", dmaFilter);
    map.setFilter("dmas-line", dmaFilter);
    // Only-deleted hides the live network (and so its click targets); deleted assets are their own source.
    map.setLayoutProperty("nodes-circle", "visibility", vis(live));
    map.setLayoutProperty("pipes-line", "visibility", vis(live));
    map.setLayoutProperty("structures-circle", "visibility", vis(live && showStructures));
    map.setLayoutProperty("connections-circle", "visibility", vis(live && showConnections));
    map.setLayoutProperty("deleted-line", "visibility", vis(showsDeleted(deletedView)));
    map.setLayoutProperty("deleted-circle", "visibility", vis(showsDeleted(deletedView)));
    map.setLayoutProperty("pipes-subnet-dash", "visibility", vis(live && colorMode === "subnetwork"));
    map.setPaintProperty("pipes-line", "line-color", colorMode === "subnetwork" ? subnetworkColorExpr(subnetworks.entries) : conditionColor);
    map.setPaintProperty("nodes-circle", "circle-color", colorMode === "subnetwork" ? subnetworkColorExpr(subnetworks.entries) : conditionColor);
    const sel = selectedDmaId ?? SELECTED_NONE;
    map.setPaintProperty("dmas-fill", "fill-opacity", ["case", ["==", ["get", "id"], sel], 0.22, 0.08]);
    map.setPaintProperty("dmas-line", "line-width", ["case", ["==", ["get", "id"], sel], 3, 1.2]);
  }, [visibleTypes, isolated, showStructures, showConnections, selectedDmaId, colorMode, deletedView, subnetworks, ready]);

  const { trace, emphasis, affectedConnectionIds } = state;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    setData(map, "trace", traceGeoJSON(trace, pipes));
    const ids = emphasis?.ids ?? [];
    const warn = emphasis?.warningIds ?? [];
    const opacity: DataDrivenPropertyValueSpecification<number> = ids.length ? ["case", ["in", ["get", "id"], ["literal", [...ids]]], 1, 0.2] : 1;
    map.setPaintProperty("nodes-circle", "circle-opacity", opacity);
    map.setPaintProperty("nodes-circle", "circle-stroke-opacity", opacity);
    map.setPaintProperty("pipes-line", "line-opacity", trace ? 0.3 : 1);
    map.setPaintProperty("nodes-circle", "circle-stroke-color", warn.length ? ["case", ["in", ["get", "id"], ["literal", [...warn]]], WARNING_HEX, NODE_STROKE] : NODE_STROKE);
    map.setPaintProperty("nodes-circle", "circle-stroke-width", warn.length ? ["case", ["in", ["get", "id"], ["literal", [...warn]]], 3.5, 1.5] : 1.5);
    const hit: ExpressionSpecification = ["in", ["get", "id"], ["literal", [...affectedConnectionIds]]];
    map.setPaintProperty("connections-circle", "circle-color", affectedConnectionIds.length ? ["case", hit, CONNECTION_HEX.affected, CONNECTION_HEX.normal] : CONNECTION_HEX.normal);
    map.setPaintProperty("connections-circle", "circle-radius", affectedConnectionIds.length ? ["case", hit, 6, 3.5] : 3.5);
  }, [trace, emphasis, affectedConnectionIds, pipes, ready]);

  const { selected, drawing, crosshair, fit } = state;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const found =
      selected?.kind === "node"
        ? nodesGeoJSON(nodes.filter((n) => n.id === selected.id))
        : selected?.kind === "pipe"
          ? pipesGeoJSON(pipes.filter((p) => p.id === selected.id))
          : selected?.kind === "structure"
            ? structuresGeoJSON(structures.filter((s) => s.id === selected.id))
            : selected?.kind === "connection"
              ? connectionsGeoJSON(connections.filter((c) => c.id === selected.id))
              : EMPTY;
    setData(map, "selected", found);
  }, [selected, nodes, pipes, structures, connections, ready]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const points = drawing?.points ?? [];
    setData(map, "draft-points", draftPointsGeoJSON(points));
    setData(map, "draft-line", draftLineGeoJSON(drawing?.kind === "dma" && points.length >= 3 ? [...points, points[0]!] : points));
    setData(map, "draft-fill", drawing?.kind === "dma" ? draftFillGeoJSON(points) : EMPTY);
  }, [drawing, ready]);

  useEffect(() => {
    const map = mapRef.current;
    if (map) map.getCanvas().style.cursor = crosshair ? "crosshair" : "";
  }, [crosshair, ready]);

  const fitKey = fit?.key;
  const fittedRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const map = mapRef.current;
    const target = stateRef.current.fit;
    // `ready` flips again after a theme change; the view must not jump back then.
    if (!map || !ready || !target || fittedRef.current === fitKey) return;
    const bounds = boundsOf(target.points);
    if (!bounds) return;
    fittedRef.current = fitKey;
    // One or two points would otherwise zoom past any basemap detail. The padding clears the floating cards.
    map.fitBounds(bounds, { padding: { top: 88, bottom: 88, left: 56, right: 56 }, duration: reduceMotion.current ? 0 : 600, maxZoom: target.maxZoom ?? 17 });
  }, [fitKey, ready]);

  return { mapRef, ready };
}
