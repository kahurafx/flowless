/*
 * The made-up BWP water network (G-01 to G-03), generated around the scheme's centre so that it runs past the
 * service points of `plan.ts`. Everything comes from hashes of its own keys, so the same file gives the same
 * network. Pure, no I/O; `uat/network.ts` writes it through the API.
 *
 * Shape: a borehole pumps into the main storage tank at the centre; four trunk mains (each behind a valve) feed
 * three routes each. Every route has a feeder valve, an inlet (a bulk meter node where the zone has a DMA), a
 * north-south spine with a section valve each side, a lateral to each side every 90 m or so, and a hydrant at
 * both ends. Neighbouring zones are linked through two normally closed valves, one on each side, so every DMA
 * is sealed. One zone (`BOREHOLE_ROUTE`) is supplied by its own borehole and elevated tank, its feeder closed.
 */
import { createHash } from "node:crypto";
import type { NodeType } from "@flowless/network";
import { CENTRE, routeCentre, type Plan } from "./plan";

export interface Point {
  lat: number;
  lng: number;
}
export type Condition = "good" | "fair" | "poor" | "critical";
export type Material = "pvc" | "ductile_iron" | "hdpe";

export interface PlannedStructure {
  key: string;
  type: "chamber" | "vault" | "manhole";
  name: string;
  location: Point;
  condition: Condition;
}
export interface PlannedNode {
  key: string;
  type: NodeType;
  name: string;
  location: Point;
  /** Valves only. */
  isOpen: boolean | null;
  structureKey: string | null;
  condition: Condition;
}
export interface PlannedPipe {
  key: string;
  from: string;
  to: string;
  path: Point[];
  diameterMm: number;
  material: Material;
  condition: Condition;
  /** The zone whose customers it can serve (spine and laterals); null for everything else. */
  serves: string | null;
}
export interface PlannedDma {
  code: string;
  routeCode: string;
  inletKey: string;
  boundaryValveKeys: string[];
  ring: Point[];
}
export interface Network {
  structures: PlannedStructure[];
  nodes: PlannedNode[];
  pipes: PlannedPipe[];
  dmas: PlannedDma[];
  subnetworks: { name: string; tier: "Transmission" | "Distribution"; controllerKey: string }[];
}

/** The zone (by position among the routes) with its own source. It has no DMA and no link to a neighbour. */
export const BOREHOLE_ROUTE = 7;
/** Pairs of zones (by position) linked through closed valves. */
const LINKS: readonly (readonly [number, number])[] = [[0, 1], [1, 2], [2, 3], [11, 0], [4, 5], [8, 9], [9, 10]];

const ROWS = 11;
const ENTRY_ROW = 5;
/** Degrees between laterals (about 89 m), so a point between two is within 45 m of one. */
const ROW_STEP = 0.0008;
const HALF = 0.004;

const hash = (key: string): number => createHash("sha256").update(`bwp-network:${key}`).digest().readUInt32BE(0);
const round = (v: number) => Number(v.toFixed(6));
const at = (origin: Point, dLat: number, dLng: number): Point => ({ lat: round(origin.lat + dLat), lng: round(origin.lng + dLng) });
const between = (a: Point, b: Point, share: number): Point => ({ lat: round(a.lat + (b.lat - a.lat) * share), lng: round(a.lng + (b.lng - a.lng) * share) });
const distance = (a: Point, b: Point) => Math.hypot(a.lat - b.lat, a.lng - b.lng);
const two = (n: number) => String(n).padStart(2, "0");

function condition(key: string): Condition {
  const n = hash(`condition:${key}`) % 100;
  return n < 72 ? "good" : n < 91 ? "fair" : n < 98 ? "poor" : "critical";
}

/** The convex hull of the points (monotone chain), pushed out from its centroid by `grow`. */
export function hullRing(points: readonly Point[], grow = 1.04): Point[] {
  const sorted = [...points].sort((a, b) => a.lng - b.lng || a.lat - b.lat);
  const cross = (o: Point, a: Point, b: Point) => (a.lng - o.lng) * (b.lat - o.lat) - (a.lat - o.lat) * (b.lng - o.lng);
  const half = (list: readonly Point[]) => {
    const out: Point[] = [];
    for (const p of list) {
      while (out.length >= 2 && cross(out[out.length - 2]!, out[out.length - 1]!, p) <= 0) out.pop();
      out.push(p);
    }
    return out.slice(0, -1);
  };
  const hull = [...half(sorted), ...half([...sorted].reverse())];
  const centre = { lat: hull.reduce((s, p) => s + p.lat, 0) / hull.length, lng: hull.reduce((s, p) => s + p.lng, 0) / hull.length };
  return hull.map((p) => between(centre, p, grow));
}

export function buildNetwork(plan: Pick<Plan, "routes" | "accounts">): Network {
  const structures: PlannedStructure[] = [];
  const nodes: PlannedNode[] = [];
  const pipes: PlannedPipe[] = [];
  const byKey = new Map<string, PlannedNode>();
  const count = plan.routes.length;
  const centres = plan.routes.map((_, i) => routeCentre(i, count));

  const node = (key: string, type: NodeType, name: string, location: Point, extra: { isOpen?: boolean; structureKey?: string } = {}) => {
    const made: PlannedNode = { key, type, name, location, isOpen: type === "valve" ? (extra.isOpen ?? true) : null, structureKey: extra.structureKey ?? null, condition: condition(key) };
    nodes.push(made);
    byKey.set(key, made);
    return key;
  };
  const structure = (key: string, type: PlannedStructure["type"], name: string, location: Point) => {
    structures.push({ key, type, name, location, condition: condition(key) });
    return key;
  };
  const pipe = (from: string, to: string, diameterMm: number, material: Material, serves: string | null = null) => {
    const a = byKey.get(from)!.location;
    const b = byKey.get(to)!.location;
    const key = `${from}>${to}`;
    pipes.push({ key, from, to, path: [a, b], diameterMm, material, condition: condition(key), serves });
  };

  /* ---------- the source, the tank and the trunk mains ---------- */
  node("pump", "pumping_station", "Borehole 1 pumping station", at(CENTRE, -0.0018, -0.0016));
  node("tank-in", "valve", "Tank inlet valve", at(CENTRE, -0.001, -0.0009));
  node("tank", "reservoir", "Main storage tank", at(CENTRE, -0.0004, -0.0003));
  structure("tank-vault", "vault", "Tank outlet vault", at(CENTRE, -0.0002, -0.0001));
  node("tank-out", "valve", "Tank outlet valve", at(CENTRE, -0.0002, -0.0001), { structureKey: "tank-vault" });
  structure("hub-manhole", "manhole", "Distribution hub manhole", at(CENTRE, 0.0002, 0.0002));
  node("hub", "junction", "Distribution hub", at(CENTRE, 0.0002, 0.0002), { structureKey: "hub-manhole" });
  pipe("pump", "tank-in", 200, "ductile_iron");
  pipe("tank-in", "tank", 200, "ductile_iron");
  pipe("tank", "tank-out", 250, "ductile_iron");
  pipe("tank-out", "hub", 250, "ductile_iron");

  const onRay = (index: number, radius: number): Point => {
    const angle = (2 * Math.PI * index) / count;
    return at(CENTRE, radius * Math.sin(angle), radius * Math.cos(angle));
  };
  const perTrunk = 3;
  for (let group = 0; group * perTrunk < count; group += 1) {
    const letter = String.fromCharCode(65 + group);
    const middle = group * perTrunk + 1;
    node(`trunk-valve:${letter}`, "valve", `Trunk valve ${letter}`, onRay(middle, 0.004));
    node(`trunk:${letter}`, "junction", `Trunk junction ${letter}`, onRay(middle, 0.008));
    pipe("hub", `trunk-valve:${letter}`, 200, "ductile_iron");
    pipe(`trunk-valve:${letter}`, `trunk:${letter}`, 200, "ductile_iron");
  }

  /* ---------- each zone ---------- */
  /** Inside its own zone's part of the map: nearer its centre than any other, with a small margin. */
  const inZone = (p: Point, index: number) => centres.every((c, other) => other === index || distance(p, centres[index]!) + 0.0002 < distance(p, c));
  const ends: string[][] = [];
  const members: string[][] = [];

  plan.routes.forEach((route, index) => {
    const zone = route.zoneCode;
    const centre = centres[index]!;
    const key = (name: string) => `${zone}:${name}`;
    const offsets = plan.accounts.filter((a) => a.route === route.name).map((a) => ({ lat: Number(a.latitude) - centre.lat, lng: Number(a.longitude) - centre.lng }));
    const mine: string[] = [];
    const own = (k: string) => {
      mine.push(k);
      return k;
    };

    node(key("feeder"), "valve", `${zone} feeder valve`, onRay(index, 0.0125), { isOpen: index !== BOREHOLE_ROUTE });
    const inlet = own(key("inlet"));
    if (route.dmaCode) {
      const chamber = structure(key("chamber"), "chamber", `${route.dmaCode} inlet chamber`, onRay(index, 0.0145));
      node(inlet, "meter", `${route.dmaCode} inlet meter`, onRay(index, 0.0145), { structureKey: chamber });
    } else node(inlet, "junction", `${zone} inlet junction`, onRay(index, 0.0145));
    pipe(`trunk:${String.fromCharCode(65 + Math.floor(index / perTrunk))}`, key("feeder"), 150, "pvc");
    pipe(key("feeder"), inlet, 150, "pvc");

    const rowLat = (row: number) => (row - ENTRY_ROW) * ROW_STEP;
    const spine = Array.from({ length: ROWS }, (_, row) => own(node(key(`row${two(row)}`), "junction", `${zone} junction ${two(row)}`, at(centre, rowLat(row), 0))));
    pipe(inlet, spine[ENTRY_ROW]!, 150, "pvc", route.routeCode);
    for (const [side, step] of [["north", 1], ["south", -1]] as const) {
      const valve = own(node(key(`valve-${side}`), "valve", `${zone} ${side} section valve`, at(centre, step * ROW_STEP * 0.5, 0)));
      pipe(spine[ENTRY_ROW]!, valve, 100, "pvc", route.routeCode);
      pipe(valve, spine[ENTRY_ROW + step]!, 100, "pvc", route.routeCode);
      for (let row = ENTRY_ROW + step; row + step >= 0 && row + step < ROWS; row += step) pipe(spine[row]!, spine[row + step]!, 100, "pvc", route.routeCode);
      const tip = step > 0 ? ROWS - 1 : 0;
      const hydrant = own(node(key(`hydrant-${side}`), "hydrant", `${zone} ${side} hydrant`, at(centre, rowLat(tip) + step * 0.0004, 0.00008)));
      pipe(spine[tip]!, hydrant, 80, "hdpe");
    }

    const outer: string[] = [];
    for (let row = 0; row < ROWS; row += 1) {
      const band = offsets.filter((o) => Math.abs(o.lat - rowLat(row)) <= ROW_STEP / 2);
      for (const [letter, sign] of [["E", 1], ["W", -1]] as const) {
        let reach = Math.min(HALF + 0.0001, Math.max(0.0006, ...band.map((o) => o.lng * sign + 0.0001)));
        while (reach > 0.0003 && !inZone(at(centre, rowLat(row), sign * reach), index)) reach *= 0.92;
        const end = own(node(key(`end${two(row)}${letter}`), "junction", `${zone} end ${two(row)}${letter}`, at(centre, rowLat(row), sign * reach)));
        const size = hash(`size:${end}`) % 2 === 0 ? 50 : 75;
        pipe(spine[row]!, end, size, "hdpe", route.routeCode);
        if (row === 0 || row === ROWS - 1) outer.push(end);
      }
    }
    ends.push(outer);
    members.push(mine);

    if (index === BOREHOLE_ROUTE) {
      const top = rowLat(ROWS - 1);
      node(key("borehole"), "pumping_station", `${zone} borehole pumping station`, at(centre, top + 0.0008, -0.0006));
      node(key("tank"), "reservoir", `${zone} elevated tank`, at(centre, top + 0.0005, -0.0003));
      node(key("tank-valve"), "valve", `${zone} tank outlet valve`, at(centre, top + 0.00025, -0.00015));
      pipe(key("borehole"), key("tank"), 100, "ductile_iron");
      pipe(key("tank"), key("tank-valve"), 150, "ductile_iron");
      pipe(key("tank-valve"), spine[ROWS - 1]!, 150, "pvc");
    }
  });

  /* ---------- links between neighbours, closed on both sides ---------- */
  const boundary = new Map<number, string[]>();
  for (const [a, b] of LINKS) {
    if (a >= count || b >= count) continue;
    const [from, to] = ends[a]!
      .flatMap((x) => ends[b]!.map((y) => [x, y] as const))
      .sort((p, q) => distance(byKey.get(p[0])!.location, byKey.get(p[1])!.location) - distance(byKey.get(q[0])!.location, byKey.get(q[1])!.location))[0]!;
    const [zoneA, zoneB] = [plan.routes[a]!.zoneCode, plan.routes[b]!.zoneCode];
    const start = byKey.get(from)!.location;
    const finish = byKey.get(to)!.location;
    const mine = node(`link:${zoneA}>${zoneB}:${zoneA}`, "valve", `${zoneA} link valve to ${zoneB}`, between(start, finish, 0.08), { isOpen: false });
    const theirs = node(`link:${zoneA}>${zoneB}:${zoneB}`, "valve", `${zoneB} link valve to ${zoneA}`, between(start, finish, 0.92), { isOpen: false });
    pipe(from, mine, 75, "hdpe");
    pipe(mine, theirs, 75, "hdpe");
    pipe(theirs, to, 75, "hdpe");
    boundary.set(a, [...(boundary.get(a) ?? []), mine]);
    boundary.set(b, [...(boundary.get(b) ?? []), theirs]);
  }

  const dmas = plan.routes.flatMap((route, index): PlannedDma[] => {
    if (!route.dmaCode) return [];
    const valves = boundary.get(index) ?? [];
    const ring = hullRing([...members[index]!, ...valves].map((k) => byKey.get(k)!.location));
    return [{ code: route.dmaCode, routeCode: route.routeCode, inletKey: `${route.zoneCode}:inlet`, boundaryValveKeys: valves, ring }];
  });

  const bore = plan.routes[BOREHOLE_ROUTE];
  const subnetworks: Network["subnetworks"] = [
    { name: "Bibirioni gravity system", tier: "Transmission", controllerKey: "tank" },
    ...(bore ? [{ name: `${bore.zoneCode} borehole system`, tier: "Distribution" as const, controllerKey: `${bore.zoneCode}:tank` }] : []),
  ];

  return { structures, nodes, pipes, dmas, subnetworks };
}
