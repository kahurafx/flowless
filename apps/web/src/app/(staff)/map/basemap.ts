import type { StyleSpecification } from "maplibre-gl";

/*
 * The basemap is configuration (NEXT_PUBLIC_BASEMAP_*), not code: a light and a dark style URL and an
 * optional access token. The token is added to requests through MapLibre's `transformRequest`, so a
 * provider that wants one (Mapbox light-v11/dark-v11, MapTiler, CARTO above its free limits) is swapped
 * in by environment alone. Pure, so it can be tested without a browser.
 */

export const DEFAULT_STYLE_LIGHT = "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json";
export const DEFAULT_STYLE_DARK = "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";
export const DEFAULT_TOKEN_PARAM = "key";

export interface BasemapConfig {
  light: string;
  dark: string;
  /** Null when no token is configured; requests are then left alone. */
  token: string | null;
  /** The query parameter the provider reads the token from (`key`, `access_token`, `api_key`). */
  tokenParam: string;
}

const clean = (value: string | undefined) => (value && value.trim() !== "" ? value.trim() : undefined);

/** Reads the raw variables (each `process.env.NEXT_PUBLIC_*` must be written out literally at the call site). */
export function basemapConfig(env: { light?: string; dark?: string; token?: string; tokenParam?: string }): BasemapConfig {
  return {
    light: clean(env.light) ?? DEFAULT_STYLE_LIGHT,
    dark: clean(env.dark) ?? DEFAULT_STYLE_DARK,
    token: clean(env.token) ?? null,
    tokenParam: clean(env.tokenParam) ?? DEFAULT_TOKEN_PARAM,
  };
}

export const styleUrlFor = (config: BasemapConfig, dark: boolean): string => (dark ? config.dark : config.light);

/** `example.co` from `a.tiles.example.co`: the token goes to the provider's sites, whichever subdomain serves tiles. */
const siteOf = (hostname: string) => hostname.split(".").slice(-2).join(".");

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Does the token belong on this request? Only the configured styles' own sites, never ours or the fallback's. */
export function tokenApplies(config: BasemapConfig, url: string): boolean {
  if (!config.token) return false;
  const host = hostOf(url);
  if (!host) return false;
  const sites = [config.light, config.dark]
    .map(hostOf)
    .filter((h): h is string => h !== null)
    .map(siteOf);
  return sites.includes(siteOf(host));
}

/** Appends the token as a query parameter, once. */
export function withToken(config: BasemapConfig, url: string): string {
  if (!tokenApplies(config, url)) return url;
  const target = new URL(url);
  if (target.searchParams.has(config.tokenParam)) return url;
  target.searchParams.append(config.tokenParam, config.token!);
  return target.toString();
}

/** MapLibre's `transformRequest`: undefined (no change) unless the token applies. */
export function transformRequestFor(config: BasemapConfig): (url: string) => { url: string } | undefined {
  return (url) => (tokenApplies(config, url) ? { url: withToken(config, url) } : undefined);
}

export const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors';

/** OpenStreetMap's raster tiles: the safe fallback when a configured style cannot be loaded. */
export const FALLBACK_STYLE: StyleSpecification = {
  version: 8,
  sources: {
    osm: { type: "raster", tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"], tileSize: 256, maxzoom: 19, attribution: OSM_ATTRIBUTION },
  },
  layers: [{ id: "basemap", type: "raster", source: "osm" }],
};

/** The fallback raster in dark mode is dimmed and desaturated (there is no second tile set). */
export const FALLBACK_PAINT = {
  light: { "raster-brightness-max": 1, "raster-saturation": -0.15, "raster-contrast": 0 },
  dark: { "raster-brightness-max": 0.42, "raster-saturation": -0.7, "raster-contrast": 0.15 },
} as const;

/**
 * Which style to show: the configured one, or the fallback once that has failed. One function so the
 * first load, a theme change and the fallback all pick a style the same way.
 */
export function styleFor(config: BasemapConfig, dark: boolean, fallback: boolean): string | StyleSpecification {
  return fallback ? FALLBACK_STYLE : styleUrlFor(config, dark);
}

/** The configured basemap for this build (the literal `process.env.NEXT_PUBLIC_*` reads are inlined by Next). */
export const BASEMAP_CONFIG: BasemapConfig = basemapConfig({
  light: process.env.NEXT_PUBLIC_BASEMAP_STYLE_LIGHT,
  dark: process.env.NEXT_PUBLIC_BASEMAP_STYLE_DARK,
  token: process.env.NEXT_PUBLIC_BASEMAP_TOKEN,
  tokenParam: process.env.NEXT_PUBLIC_BASEMAP_TOKEN_PARAM,
});
