import { describe, expect, it } from "vitest";
import type { ConnectionDto, NodeDto, PipeDto, StructureDto } from "@/data/gis";
import { assetActions, assetFacts, branchHref, branchOptionLabel, popupSubtitle, toolStates, type AssetData } from "./map-view";

const loc = { lat: -1.2, lng: 36.8 };
const valve = { id: "n1", name: "Valve 7", type: "valve", condition: "fair", isOpen: false, lastInspectedAt: null, location: loc } as unknown as NodeDto;
const meter = { id: "n2", name: "Meter 2", type: "meter", condition: "good", isOpen: null, lastInspectedAt: new Date("2026-01-05T00:00:00Z"), location: loc } as unknown as NodeDto;
const pipe = { id: "p1", diameterMm: 150, material: "pvc", condition: "poor", lengthM: 120.4 } as unknown as PipeDto;
const structure = { id: "s1", name: "Pump house", type: "building", condition: "good", lastInspectedAt: null, location: loc } as unknown as StructureDto;
const connection = { id: "c1", connectionNumber: "SC-1", pipeId: "p1", location: loc } as unknown as ConnectionDto;
const data: AssetData = { nodes: [valve, meter], pipes: [pipe], structures: [structure], connections: [connection] };
const fmt = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "Never");

describe("assetActions", () => {
  const all = { writable: true, canLog: true, canDelete: true };
  it("offers everything on a writable branch to a full editor", () => {
    expect(assetActions({ kind: "node", nodeType: "valve", ...all })).toEqual({ inspect: true, operate: true, edit: true, move: true, remove: true });
  });
  it("logging does not depend on the branch being writable", () => {
    expect(assetActions({ kind: "node", nodeType: "valve", writable: false, canLog: true, canDelete: true })).toEqual({ inspect: true, operate: true, edit: false, move: false, remove: false });
  });
  it("offers nothing to a viewer", () => {
    expect(assetActions({ kind: "node", nodeType: "valve", writable: false, canLog: false, canDelete: false })).toEqual({ inspect: false, operate: false, edit: false, move: false, remove: false });
  });
  it("operate is for valves only; delete needs the delete permission", () => {
    expect(assetActions({ kind: "node", nodeType: "meter", ...all }).operate).toBe(false);
    expect(assetActions({ kind: "pipe", ...all, canDelete: false }).remove).toBe(false);
    expect(assetActions({ kind: "pipe", ...all }).move).toBe(false);
  });
  it("structures can only be inspected, connections nothing", () => {
    expect(assetActions({ kind: "structure", ...all })).toEqual({ inspect: true, operate: false, edit: false, move: false, remove: false });
    expect(assetActions({ kind: "connection", ...all })).toEqual({ inspect: false, operate: false, edit: false, move: false, remove: false });
  });
});

describe("assetFacts", () => {
  it("shows a valve's state and last inspection", () => {
    const f = assetFacts({ kind: "node", id: "n1" }, data, fmt)!;
    expect(f.title).toBe("Valve 7");
    expect(popupSubtitle(f)).toBe("Valve · Fair");
    expect(f.rows).toEqual([
      { label: "Valve state", value: "Closed" },
      { label: "Last inspected", value: "Never" },
    ]);
    expect(f.at).toEqual(loc);
  });
  it("leaves the valve row off other nodes", () => {
    expect(assetFacts({ kind: "node", id: "n2" }, data, fmt)!.rows).toEqual([{ label: "Last inspected", value: "2026-01-05" }]);
  });
  it("describes a pipe, a structure and a connection", () => {
    const p = assetFacts({ kind: "pipe", id: "p1" }, data, fmt)!;
    expect(p.title).toBe("150 mm PVC pipe");
    expect(p.rows).toEqual([{ label: "Length", value: "120 m" }]);
    expect(p.at).toBeNull();
    expect(assetFacts({ kind: "structure", id: "s1" }, data, fmt)!.title).toBe("Pump house");
    const c = assetFacts({ kind: "connection", id: "c1" }, data, fmt)!;
    expect(c.condition).toBeNull();
    expect(popupSubtitle(c)).toBe("Service connection");
    expect(c.rows[0]!.value).toBe("150 mm PVC pipe");
  });
  it("is null for an asset that is not on this branch", () => {
    expect(assetFacts({ kind: "node", id: "gone" }, data, fmt)).toBeNull();
  });
});

describe("toolStates", () => {
  it("is all on when writable, with Move waiting for a selected node", () => {
    const t = toolStates({ writable: true, why: null, selectedNodeId: null });
    expect(t["add-node"].enabled && t["draw-pipe"].enabled && t["draw-dma"].enabled).toBe(true);
    expect(t["move-node"]).toEqual({ enabled: false, reason: "Select a node first, then choose Move." });
    expect(toolStates({ writable: true, why: null, selectedNodeId: "n1" })["move-node"].enabled).toBe(true);
  });
  it("turns every edit tool off with the reason, but never Select", () => {
    const why = "You can view the network but not change it.";
    const t = toolStates({ writable: false, why, selectedNodeId: "n1" });
    expect(t.select.enabled).toBe(true);
    for (const k of ["add-node", "draw-pipe", "move-node", "draw-dma"] as const) expect(t[k]).toEqual({ enabled: false, reason: why });
  });
  it("still gives a reason when the API had none", () => {
    expect(toolStates({ writable: false, why: null, selectedNodeId: null })["add-node"].reason).toMatch(/can't change/);
  });
});

describe("branches", () => {
  it("builds the chooser's links, keeping the job only on its own branch", () => {
    const job = { id: "j1", branch: "wo-1" };
    expect(branchHref("main", job)).toBe("/map");
    expect(branchHref("wo-1", job)).toBe("/map?branch=wo-1&job=j1");
    expect(branchHref("fld-u 1", job)).toBe("/map?branch=fld-u%201");
    expect(branchHref("wo-1", null)).toBe("/map?branch=wo-1");
  });
  it("labels job branches with the branch id", () => {
    expect(branchOptionLabel({ kind: "main", label: "Live network", branch: "main" })).toBe("Live network");
    expect(branchOptionLabel({ kind: "job", label: "WO-1 · Fix", branch: "wo-1" })).toBe("WO-1 · Fix (wo-1)");
  });
});
