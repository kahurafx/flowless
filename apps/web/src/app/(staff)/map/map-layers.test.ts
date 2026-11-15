import type { LayerSpecification } from "maplibre-gl";
import { describe, expect, it } from "vitest";
import { LAYER_SPECS, restoreLayers, SOURCE_IDS, type LayerHost } from "./map-layers";

/** A map that remembers what was added, and can lose it all like a style change does. */
function fakeMap() {
  const sources = new Set<string>();
  const layers: string[] = [];
  const calls: string[] = [];
  const host: LayerHost = {
    getSource: (id) => (sources.has(id) ? {} : undefined),
    addSource: (id) => {
      if (sources.has(id)) throw new Error(`duplicate source ${id}`);
      sources.add(id);
      calls.push(`source:${id}`);
    },
    getLayer: (id) => (layers.includes(id) ? {} : undefined),
    addLayer: (spec: LayerSpecification) => {
      if (layers.includes(spec.id)) throw new Error(`duplicate layer ${spec.id}`);
      if ("source" in spec && typeof spec.source === "string" && !sources.has(spec.source)) throw new Error(`layer ${spec.id} before its source`);
      layers.push(spec.id);
      calls.push(`layer:${spec.id}`);
    },
  };
  return {
    host,
    wipe: () => {
      sources.clear();
      layers.length = 0;
    },
    layers,
    calls,
  };
}

describe("restoreLayers", () => {
  it("adds every source before the layers that use it, in spec order", () => {
    const m = fakeMap();
    restoreLayers(m.host);
    expect(m.layers).toEqual(LAYER_SPECS.map((l) => l.id));
    expect(m.calls.slice(0, SOURCE_IDS.length)).toEqual(SOURCE_IDS.map((s) => `source:${s}`));
  });
  it("is idempotent", () => {
    const m = fakeMap();
    restoreLayers(m.host);
    const n = m.calls.length;
    expect(() => restoreLayers(m.host)).not.toThrow();
    expect(m.calls.length).toBe(n);
  });
  it("re-adds everything in the same order after a style change wipes it", () => {
    const m = fakeMap();
    restoreLayers(m.host);
    const first = [...m.layers];
    m.wipe();
    restoreLayers(m.host);
    expect(m.layers).toEqual(first);
  });
  it("keeps drawing handles above nodes, nodes above pipes, and every layer has a known source", () => {
    const ids = LAYER_SPECS.map((l) => l.id);
    expect(ids.indexOf("pipes-line")).toBeLessThan(ids.indexOf("nodes-circle"));
    expect(ids.indexOf("nodes-circle")).toBeLessThan(ids.indexOf("draft-points"));
    expect(ids.indexOf("dmas-fill")).toBe(0);
    for (const l of LAYER_SPECS) expect(SOURCE_IDS).toContain("source" in l ? l.source : "");
    expect(new Set(ids).size).toBe(ids.length);
  });
});
