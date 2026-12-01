import { describe, expect, it } from "vitest";
import type { ConnectionDto, DmaDto, NodeDto, PipeDto, StructureDto } from "@/data/gis";
import { assetIdFrom, assetPageActions, attentionOf, buildAssetRows, filterAssetRows, mapHrefFor, NO_DMA, showBranchValue, summariseDmas } from "./gis-view";

describe("branch review values", () => {
  it("shows a moment as the organization's day", () => {
    const at = new Date("2026-11-30T21:30:00Z");
    expect(showBranchValue(at, { locale: "en-GB", timeZone: "Africa/Nairobi" })).toBe("1 Dec 2026");
    expect(showBranchValue(at, { locale: "en-GB", timeZone: "America/New_York" })).toBe("30 Nov 2026");
  });
});

const at = { lat: -1.28, lng: 36.8 };
const node = (id: string, p: Partial<NodeDto> = {}) =>
  ({ id, versionId: `v-${id}`, branch: "main", type: "junction", name: id, location: at, condition: "good", isOpen: null, structureId: null, installedAt: null, lastInspectedAt: null, junction: null, ...p }) as NodeDto;
const pipe = (id: string, from: string, to: string, p: Partial<PipeDto> = {}) =>
  ({ id, versionId: `v-${id}`, branch: "main", fromNodeId: from, toNodeId: to, path: [at, at], material: "pvc", diameterMm: 100, condition: "good", lengthM: 250, ...p }) as PipeDto;
const structure = (id: string, p: Partial<StructureDto> = {}) =>
  ({ id, versionId: `v-${id}`, branch: "main", type: "tank", name: id, location: at, condition: "fair", installedAt: null, lastInspectedAt: null, ...p }) as StructureDto;
const ring = [
  { lat: -1.27, lng: 36.79 },
  { lat: -1.27, lng: 36.81 },
  { lat: -1.29, lng: 36.81 },
  { lat: -1.29, lng: 36.79 },
];
const dma = (id: string, name: string, inlet: string | null): DmaDto =>
  ({ id, versionId: `v-${id}`, branch: "main", name, color: "#3b82f6", tierId: "t1", inletMeterId: inlet, boundaryValveIds: [], ring }) as DmaDto;

const nodes = [node("m1", { type: "meter", name: "Inlet 1" }), node("j1", { name: "Junction A" }), node("far", { name: "Far", location: { lat: 5, lng: 5 } }), node("v1", { type: "valve", name: "Valve 1", location: { lat: 5, lng: 5 }, isOpen: false, condition: "critical", lastInspectedAt: new Date("2026-01-01") })];
const pipes = [pipe("p1", "m1", "j1", { condition: "poor" })];
const structures = [structure("s1", { name: "Tank", lastInspectedAt: new Date("2026-02-01") })];
const connections = [] as ConnectionDto[];

describe("asset register rows (G-01 to G-03)", () => {
  const rows = buildAssetRows({ nodes, pipes, structures, dmas: [dma("d1", "Kahawa", "m1")], connections });

  it("lists nodes, pipes and structures as one list, sorted by name", () => {
    expect(rows).toHaveLength(6);
    expect(rows.map((r) => r.typeKey).sort()).toEqual(["junction", "junction", "meter", "pipe", "structure", "valve"]);
    expect(rows.map((r) => r.name)).toEqual([...rows.map((r) => r.name)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));
  });

  it("puts assets in the DMA the inlet trace reaches, and nothing else", () => {
    const by = Object.fromEntries(rows.map((r) => [r.id, r.dmaId]));
    expect(by.m1).toBe("d1");
    expect(by.j1).toBe("d1");
    expect(by.p1).toBe("d1");
    expect(by.far).toBeNull();
  });

  it("gives the first DMA in name order an asset that two claim", () => {
    const both = buildAssetRows({ nodes, pipes, structures, dmas: [dma("d2", "Zeta", "m1"), dma("d1", "Alpha", "m1")], connections });
    expect(both.find((r) => r.id === "m1")?.dmaName).toBe("Alpha");
  });

  it("marks pipes as not tracked for inspection and describes them", () => {
    const p = rows.find((r) => r.id === "p1")!;
    expect(p.inspectionTracked).toBe(false);
    expect(p.name).toBe("100 mm PVC pipe");
    expect(p.detail).toBe("250 m");
  });

  it("filters by type, condition, DMA, outside every DMA and search", () => {
    expect(filterAssetRows(rows, { type: "pipe" })).toHaveLength(1);
    expect(filterAssetRows(rows, { condition: "critical" }).map((r) => r.id)).toEqual(["v1"]);
    expect(filterAssetRows(rows, { dma: "d1" }).map((r) => r.id).sort()).toEqual(["j1", "m1", "p1"]);
    expect(filterAssetRows(rows, { dma: NO_DMA }).every((r) => r.dmaId === null)).toBe(true);
    expect(filterAssetRows(rows, { q: " junction a " }).map((r) => r.id)).toEqual(["j1"]);
    expect(filterAssetRows(rows, { type: "valve", condition: "good" })).toHaveLength(0);
    expect(filterAssetRows(rows, {})).toHaveLength(rows.length);
  });

  it("counts poor and critical first, and nodes and structures never inspected (not pipes)", () => {
    const a = attentionOf(rows);
    expect(a.worst.map((r) => r.id)).toEqual(["v1", "p1"]);
    expect(a.neverInspected.map((r) => r.id).sort()).toEqual(["far", "j1", "m1"]);
  });
});

describe("DMA summaries", () => {
  it("counts members and length from the inlet trace, and says when there is no inlet", () => {
    const [a, b] = summariseDmas({ dmas: [dma("d2", "No inlet", null), dma("d1", "Kahawa", "m1")], nodes, pipes, connections });
    expect(a).toMatchObject({ id: "d1", hasInlet: true, nodes: 2, pipes: 1, inletMeterName: "Inlet 1" });
    expect(a!.lengthM).toBe(250);
    expect(b).toMatchObject({ id: "d2", hasInlet: false, nodes: 0, pipes: 0, inletMeterName: null });
  });
});

describe("asset page actions", () => {
  it("lets an editor without gis:post inspect but not change the live network", () => {
    const a = assetPageActions({ kind: "node", nodeType: "valve", permissions: ["gis:read", "gis:edit"] });
    expect(a).toMatchObject({ inspect: true, operate: true, edit: false, remove: false });
  });
  it("needs gis:post to edit and gis:post with gis:delete to delete", () => {
    expect(assetPageActions({ kind: "pipe", permissions: ["gis:read", "gis:post"] })).toMatchObject({ edit: true, remove: false, inspect: false });
    expect(assetPageActions({ kind: "pipe", permissions: ["gis:read", "gis:post", "gis:delete"] })).toMatchObject({ edit: true, remove: true });
  });
  it("is read-only for gis:read alone, and structures cannot be edited or deleted here", () => {
    expect(assetPageActions({ kind: "node", nodeType: "junction", permissions: ["gis:read"] })).toEqual({ inspect: false, operate: false, edit: false, move: false, remove: false });
    expect(assetPageActions({ kind: "structure", permissions: ["gis:read", "gis:edit", "gis:post", "gis:delete"] })).toMatchObject({ inspect: true, edit: false, remove: false });
  });
});

describe("addresses", () => {
  it("accepts only uuids as asset ids", () => {
    expect(assetIdFrom("9b2f0c1e-4a7d-4c1e-8f3a-123456789abc")).not.toBeNull();
    expect(assetIdFrom("../etc")).toBeNull();
    expect(assetIdFrom("123")).toBeNull();
  });
  it("links to the asset on the map", () => {
    expect(mapHrefFor("a1")).toBe("/map?asset=a1");
  });
});
