import { describe, expect, it } from "vitest";
import { basemapConfig, DEFAULT_STYLE_DARK, DEFAULT_STYLE_LIGHT, FALLBACK_STYLE, styleFor, tokenApplies, transformRequestFor, withToken } from "./basemap";

describe("basemapConfig", () => {
  it("defaults to CARTO Positron and Dark Matter with no token", () => {
    expect(basemapConfig({})).toEqual({ light: DEFAULT_STYLE_LIGHT, dark: DEFAULT_STYLE_DARK, token: null, tokenParam: "key" });
  });
  it("treats blank variables as unset and trims the rest", () => {
    const c = basemapConfig({ light: "  ", dark: " https://x.test/dark.json ", token: "", tokenParam: "access_token" });
    expect(c.light).toBe(DEFAULT_STYLE_LIGHT);
    expect(c.dark).toBe("https://x.test/dark.json");
    expect(c.token).toBeNull();
    expect(c.tokenParam).toBe("access_token");
  });
});

describe("styleFor", () => {
  const c = basemapConfig({});
  it("picks by theme, and the fallback wins once the style has failed", () => {
    expect(styleFor(c, false, false)).toBe(DEFAULT_STYLE_LIGHT);
    expect(styleFor(c, true, false)).toBe(DEFAULT_STYLE_DARK);
    expect(styleFor(c, true, true)).toBe(FALLBACK_STYLE);
  });
});

describe("token handling", () => {
  const c = basemapConfig({
    light: "https://api.mapbox.com/styles/v1/mapbox/light-v11",
    dark: "https://api.mapbox.com/styles/v1/mapbox/dark-v11",
    token: "tok",
    tokenParam: "access_token",
  });
  it("leaves every URL alone without a token", () => {
    const none = basemapConfig({});
    expect(withToken(none, DEFAULT_STYLE_LIGHT)).toBe(DEFAULT_STYLE_LIGHT);
    expect(transformRequestFor(none)(DEFAULT_STYLE_LIGHT)).toBeUndefined();
  });
  it("appends the token with ? or & as the URL needs", () => {
    expect(withToken(c, "https://api.mapbox.com/styles/v1/mapbox/light-v11")).toBe("https://api.mapbox.com/styles/v1/mapbox/light-v11?access_token=tok");
    expect(withToken(c, "https://api.mapbox.com/v4/a/1/2/3.mvt?sku=1")).toBe("https://api.mapbox.com/v4/a/1/2/3.mvt?sku=1&access_token=tok");
  });
  it("does not duplicate a token already on the URL", () => {
    const url = "https://api.mapbox.com/styles/v1/mapbox/light-v11?access_token=other";
    expect(withToken(c, url)).toBe(url);
  });
  it("reaches the provider's other subdomains but never foreign hosts, our own origin or the fallback", () => {
    expect(tokenApplies(c, "https://tiles.mapbox.com/x/1/2/3.png")).toBe(true);
    expect(tokenApplies(c, "https://tile.openstreetmap.org/1/2/3.png")).toBe(false);
    expect(tokenApplies(c, "/maplibre/maplibre-gl-worker.mjs")).toBe(false);
    expect(tokenApplies(c, "http://localhost:3000/api/x")).toBe(false);
    expect(transformRequestFor(c)("https://tile.openstreetmap.org/1/2/3.png")).toBeUndefined();
    expect(transformRequestFor(c)("https://api.mapbox.com/fonts/v1/a/b/0-255.pbf")).toEqual({ url: "https://api.mapbox.com/fonts/v1/a/b/0-255.pbf?access_token=tok" });
  });
});
