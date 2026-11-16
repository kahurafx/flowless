import type { AssetCondition, NodeType } from "./gis";

/*
 * The network map's look, shared by the web map (apps/web .../map/map-config.ts, basemap.ts) and the
 * phone (apps/mobile src/lib/map-style.ts). MapLibre paints with literal colours, not CSS variables,
 * so these are hex values chosen to read on both the light and the dark basemap.
 */

export const BASEMAP_STYLE_LIGHT = "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json";
export const BASEMAP_STYLE_DARK = "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";

export const MAP_CONDITION_HEX: Record<AssetCondition, string> = {
  good: "#16a34a",
  fair: "#eab308",
  poor: "#f97316",
  critical: "#dc2626",
  unknown: "#64748b",
};

export const MAP_NODE_RADIUS: Record<NodeType, number> = { reservoir: 9, pumping_station: 8, valve: 6, junction: 4, meter: 6, hydrant: 6 };
export const MAP_TRACE_HEX = { upstream: "#d946ef", downstream: "#06b6d4" } as const;
export const MAP_TRACE_ORIGIN = "#facc15";
export const MAP_WARNING_HEX = "#ef4444";
export const MAP_CONNECTION_HEX = { normal: "#0d9488", affected: "#ef4444" } as const;
export const MAP_NODE_STROKE = "#ffffff";
