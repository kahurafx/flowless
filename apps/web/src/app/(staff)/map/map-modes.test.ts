import { describe, expect, it } from "vitest";
import type { NodeDto, PipeDto, SubnetworkDto } from "@/data/gis";
import { SUBNETWORK_NONE_HEX, SUBNETWORK_PALETTE } from "./map-config";
import { assignSubnetworks, deletedInDma, dmaOnly, findAssetById, findAssets, restoreAvailability, showsDeleted, showsLive, subnetworkColorExpr, toDeletedAssets, tracesAvailable, withDmaParam, type DeletedAsset } from "./map-modes";

const at = (lat: number, lng: number) => ({ lat, lng });
const node = (id: string, type: NodeDto["type"], lat = 0, lng = 0, extra: Partial<NodeDto> = {}) =>
  ({ id, name: `Node ${id}`, type, location: at(lat, lng), condition: "good", isOpen: type === "valve" ? true : null, structureId: null, ...extra }) as unknown as NodeDto;
const pipe = (id: string, from: string, to: string) => ({ id, fromNodeId: from, toNodeId: to, path: [at(0, 0), at(0, 1)], diameterMm: 100, material: "pvc", condition: "good", lengthM: 10 }) as unknown as PipeDto;
const sub = (id: string, name: string, controllerNodeId: string) => ({ id, name, tierId: "t", controllerNodeId, lastValidatedAt: null }) as SubnetworkDto;

// R1 -- J1 -- J2 -- V(closed) -- J3 -- J4 ; second source R2 -- J5
const nodes = [node("R1", "reservoir"), node("J1", "junction"), node("J2", "junction"), node("V", "valve", 0, 0, { isOpen: false }), node("J3", "junction"), node("J4", "junction"), node("R2", "reservoir"), node("J5", "junction")];
const pipes = [pipe("p1", "R1", "J1"), pipe("p2", "J1", "J2"), pipe("p3", "J2", "V"), pipe("p4", "V", "J3"), pipe("p5", "J3", "J4"), pipe("p6", "R2", "J5")];

describe("subnetwork colouring", () => {
  it("traces membership live, stops at a closed valve and assigns by name order", () => {
    const a = assignSubnetworks([sub("s2", "West", "R2"), sub("s1", "East", "R1")], nodes, pipes);
    expect(a.entries.map((e) => e.name)).toEqual(["East", "West"]);
    expect(a.nodes.get("J2")).toBe("s1");
    expect(a.nodes.get("J3")).toBeUndefined();
    expect(a.nodes.get("J5")).toBe("s2");
    expect(a.pipes.get("p2")).toBe("s1");
    expect(a.pipes.get("p4")).toBeUndefined();
    expect(a.entries.map((e) => e.dashed)).toEqual([false, true]);
    expect(a.entries.map((e) => e.color)).toEqual([SUBNETWORK_PALETTE[0], SUBNETWORK_PALETTE[1]]);
  });
  it("gives a shared node to the first subnetwork and ignores a controller missing from the branch", () => {
    const a = assignSubnetworks([sub("a", "A", "R1"), sub("b", "B", "R1"), sub("c", "C", "gone")], nodes, pipes);
    expect(a.nodes.get("J1")).toBe("a");
    expect(a.entries.find((e) => e.id === "b")!.nodeCount).toBe(0);
    expect(a.entries.find((e) => e.id === "c")!.nodeCount).toBe(0);
  });
  it("builds a match expression with a neutral fallback", () => {
    const expr = subnetworkColorExpr([{ id: "s1", color: "#111111" }, { id: "s2", color: "#222222" }]);
    expect(expr).toEqual(["match", ["get", "subnetworkId"], "s1", "#111111", "s2", "#222222", SUBNETWORK_NONE_HEX]);
    expect(subnetworkColorExpr([])).toBe(SUBNETWORK_NONE_HEX);
  });
  it("cycles the palette past its length", () => {
    const many = Array.from({ length: SUBNETWORK_PALETTE.length + 1 }, (_, i) => sub(`s${i}`, `S${String(i).padStart(2, "0")}`, "R1"));
    expect(assignSubnetworks(many, nodes, pipes).entries.at(-1)!.color).toBe(SUBNETWORK_PALETTE[0]);
  });
});

describe("deleted assets", () => {
  const stamp = (d: string) => ({ deletedAt: new Date(d), deletedByUserId: "u" });
  const assets = toDeletedAssets({
    nodes: [{ ...node("n1", "valve", 1, 1), ...stamp("2026-01-02") }] as never,
    pipes: [{ ...pipe("pp", "a", "b"), path: [at(2, 2), at(3, 3), at(4, 4)], ...stamp("2026-01-05") }] as never,
    structures: [{ id: "st", name: "Chamber 1", type: "chamber", location: at(5, 5), ...stamp("2026-01-01") }] as never,
    connections: [{ id: "c1", connectionNumber: "C-9", location: at(6, 6), ...stamp("2026-01-03") }] as never,
  });
  it("lists newest first with a place to anchor each", () => {
    expect(assets.map((a) => a.id)).toEqual(["pp", "c1", "n1", "st"]);
    expect(assets[0]!.at).toEqual(at(3, 3));
    expect(assets[1]!.title).toBe("Connection C-9");
  });
  it("modes decide what is drawn and whether traces run", () => {
    expect([showsLive("hide"), showsLive("show"), showsLive("only")]).toEqual([true, true, false]);
    expect([showsDeleted("hide"), showsDeleted("show"), showsDeleted("only")]).toEqual([false, true, true]);
    expect([tracesAvailable("hide"), tracesAvailable("show"), tracesAvailable("only")]).toEqual([true, true, false]);
  });
  it("offers restore only on main to members who may delete and post", () => {
    expect(restoreAvailability({ branch: "main", canDelete: true, canPost: true }).available).toBe(true);
    expect(restoreAvailability({ branch: "main", canDelete: false, canPost: true })).toMatchObject({ available: false });
    expect(restoreAvailability({ branch: "main", canDelete: true, canPost: false }).available).toBe(false);
    const off = restoreAvailability({ branch: "wo-123", canDelete: true, canPost: true });
    expect(off.available).toBe(false);
    expect(off.reason).toMatch(/live network/);
  });
  it("keeps only deleted assets inside a DMA ring", () => {
    const ring = [at(0, 0), at(0, 3.5), at(3.5, 3.5), at(3.5, 0)];
    expect(deletedInDma(assets, ring).map((a: DeletedAsset) => a.id).sort()).toEqual(["n1", "pp"]);
  });
});

describe("one DMA on its own", () => {
  const ring = [at(-1, -1), at(-1, 2), at(2, 2), at(2, -1)];
  // R2 and J5 sit outside the ring, so the second source's pipe is not the DMA's.
  const housed = [...nodes.slice(0, 2), node("J2", "junction", 0, 0, { structureId: "st1" }), ...nodes.slice(3, 6), node("R2", "reservoir", 50, 50), node("J5", "junction", 50, 50)];
  const dma = { id: "d1", inletMeterId: "R1", ring, boundaryValveIds: [] as string[] };
  it("gathers the members the server's membership gives, with their pipes, structures and connections", () => {
    const r = dmaOnly(dma, housed, pipes, [{ id: "k1", pipeId: "p2" }, { id: "k2", pipeId: "p6" }, { id: "k3", pipeId: null }])!;
    expect(r.dmaId).toBe("d1");
    expect(r.nodeIds).toContain("J1");
    expect(r.pipeIds).toContain("p2");
    expect(r.structureIds).toEqual(["st1"]);
    expect(r.connectionIds).toEqual(["k1"]);
  });
  it("is null without an inlet meter", () => {
    expect(dmaOnly({ ...dma, inletMeterId: null as unknown as string }, nodes, pipes, [])).toBeNull();
  });
  it("sets and removes the dma parameter, keeping the rest", () => {
    expect(withDmaParam("?branch=wo-1&job=j", "d1")).toBe("?branch=wo-1&job=j&dma=d1");
    expect(withDmaParam("?dma=d1&branch=b", null)).toBe("?branch=b");
    expect(withDmaParam("?dma=d1", null)).toBe("");
    expect(withDmaParam("", "d1")).toBe("?dma=d1");
  });
});

describe("find asset", () => {
  const data = {
    nodes: [node("a", "valve", 1, 1, { name: "Main valve" } as never), node("b", "junction", 2, 2, { name: "Valve chamber junction" } as never)],
    structures: [{ id: "s", name: "Pump house", type: "chamber", location: at(3, 3) }] as never,
    connections: [{ id: "c", connectionNumber: "KW-100", location: at(4, 4) }] as never,
  };
  it("matches by name or connection number, names starting with the text first", () => {
    expect(findAssets("valve", data).map((a) => a.id)).toEqual(["b", "a"]);
    expect(findAssets("kw-1", data)[0]).toMatchObject({ kind: "connection", id: "c" });
    expect(findAssets("  ", data)).toEqual([]);
    expect(findAssets("zzz", data)).toEqual([]);
  });
  it("limits results", () => {
    expect(findAssets("node", { ...data, nodes: Array.from({ length: 20 }, (_, i) => node(`n${i}`, "junction")) }, 5)).toHaveLength(5);
  });
  it("finds an asset by id for the ?asset= link, a pipe at its middle vertex, and ignores an unknown id", () => {
    const withPipes = { ...data, pipes: [pipe("p1", "a", "b")] };
    expect(findAssetById("a", withPipes)).toMatchObject({ kind: "node", id: "a", at: at(1, 1) });
    expect(findAssetById("s", withPipes)).toMatchObject({ kind: "structure" });
    expect(findAssetById("c", withPipes)).toMatchObject({ kind: "connection" });
    expect(findAssetById("p1", withPipes)).toMatchObject({ kind: "pipe", at: at(0, 1) });
    expect(findAssetById("nope", withPipes)).toBeNull();
    expect(findAssetById(null, withPipes)).toBeNull();
  });
});
