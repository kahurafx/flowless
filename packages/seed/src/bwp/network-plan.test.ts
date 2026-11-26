// Synthetic data only: no value here comes from the real balances file.
import { dmaMembership, isClosedValve, isSource, nearestPipe, pointInRing, traceDirectional, traceIsolation } from "@flowless/network";
import { describe, expect, it } from "vitest";
import { BOREHOLE_ROUTE, buildNetwork } from "./network-plan";
import { type Plan, type PlannedAccount, routeCentre } from "./plan";

const COUNT = 12;
const two = (n: number) => String(n).padStart(2, "0");
const routes: Plan["routes"] = Array.from({ length: COUNT }, (_, i) => ({ name: `ROUTE ${i + 1}`, zoneCode: `Z-${two(i + 1)}`, routeCode: `R-${two(i + 1)}`, dmaCode: i < 3 ? `DMA-${two(i + 1)}` : null }));
/** A grid over the whole square the customer step scatters a route's service points in. */
const STEPS = Array.from({ length: 17 }, (_, i) => -0.004 + i * 0.0005);
const accounts = routes.flatMap((route, r) => {
  const centre = routeCentre(r, COUNT);
  return STEPS.flatMap((dLat, i) =>
    STEPS.map((dLng, j) => ({ number: `${r}-${i}-${j}`, route: route.name, latitude: (centre.lat + dLat).toFixed(6), longitude: (centre.lng + dLng).toFixed(6) }) as PlannedAccount),
  );
});
const net = buildNetwork({ routes, accounts });
const nodes = net.nodes.map((n) => ({ ...n, id: n.key }));
const pipes = net.pipes.map((p) => ({ ...p, id: p.key, fromNodeId: p.from, toNodeId: p.to }));
const byKey = new Map(nodes.map((n) => [n.id, n]));
const neighbours = new Map<string, string[]>();
for (const p of pipes) {
  neighbours.set(p.from, [...(neighbours.get(p.from) ?? []), p.to]);
  neighbours.set(p.to, [...(neighbours.get(p.to) ?? []), p.from]);
}

/** What water reaches from these sources: closed valves are touched, never passed. */
function fed(sources: string[]): Set<string> {
  const seen = new Set(sources);
  const queue = [...sources];
  for (let head = 0; head < queue.length; head += 1) {
    if (isClosedValve(byKey.get(queue[head]!))) continue;
    for (const next of neighbours.get(queue[head]!) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

describe("BWP network", () => {
  it("is the same for the same plan", () => {
    expect(buildNetwork({ routes, accounts: [...accounts].reverse() })).toEqual(net);
  });

  it("has unique keys and names, and pipes between nodes it has", () => {
    for (const list of [net.structures, net.nodes, net.pipes]) expect(new Set(list.map((x) => x.key)).size).toBe(list.length);
    expect(new Set(net.nodes.map((n) => n.name)).size).toBe(net.nodes.length);
    for (const p of net.pipes) expect([byKey.has(p.from), byKey.has(p.to), p.from === p.to]).toEqual([true, true, false]);
    expect(new Set(net.nodes.map((n) => n.type))).toEqual(new Set(["reservoir", "pumping_station", "valve", "junction", "meter", "hydrant"]));
  });

  it("is connected, and supplied everywhere with the valves as they stand", () => {
    expect(fed(nodes.filter(isSource).map((n) => n.id)).size).toBe(nodes.length);
    // The gravity system alone reaches every zone but the borehole's own.
    const gravity = fed(["tank"]);
    const bore = routes[BOREHOLE_ROUTE]!.zoneCode;
    const unreached = nodes.filter((n) => !gravity.has(n.id)).map((n) => n.id);
    expect(unreached.length).toBeGreaterThan(0);
    expect(unreached.filter((id) => !id.startsWith(`${bore}:`))).toEqual([]);
  });

  it("seals each DMA: its inlet feeds exactly what its boundary holds", () => {
    expect(net.dmas.map((d) => d.code)).toEqual(["DMA-01", "DMA-02", "DMA-03"]);
    for (const dma of net.dmas) {
      const zone = routes.find((r) => r.dmaCode === dma.code)!.zoneCode;
      const found = dmaMembership({ inletMeterId: dma.inletKey, ring: dma.ring, boundaryValveIds: dma.boundaryValveKeys }, nodes, pipes);
      expect(dma.boundaryValveKeys.length).toBeGreaterThan(0);
      expect(found.openBoundaryValveIds).toEqual([]);
      expect(found.outsideBoundary).toEqual([]);
      expect(found.insideNotTraced).toEqual([]);
      // No node of another zone is inside the ring.
      expect(nodes.filter((n) => pointInRing(n.location, dma.ring) && !n.id.startsWith(`${zone}:`) && !n.id.includes(`:${zone}`))).toEqual([]);
    }
  });

  it("traces from a zone's end back to its source, and downstream stays in the zone", () => {
    const upstream = traceDirectional("Z-01:end09E", "upstream", nodes, pipes).map((n) => n.id);
    expect(upstream).toEqual(expect.arrayContaining(["tank", "hub", "Z-01:inlet", "Z-01:valve-north"]));
    const down = traceDirectional("Z-01:inlet", "downstream", nodes, pipes).map((n) => n.id);
    expect(down.filter((id) => !id.startsWith("Z-01:") && !id.startsWith("link:"))).toEqual([]);
    const bore = routes[BOREHOLE_ROUTE]!.zoneCode;
    expect(traceDirectional(`${bore}:end09E`, "upstream", nodes, pipes).map((n) => n.id)).toContain(`${bore}:tank`);
  });

  it("isolates any customer pipe away from the sources without leaving a source connected", () => {
    for (const pipe of pipes.filter((p) => p.serves)) {
      const found = traceIsolation(pipe.id, nodes, pipes);
      expect([pipe.id, found.unisolatedSources.map((n) => n.id)]).toEqual([pipe.id, []]);
      expect(found.valvesToClose.length).toBeGreaterThan(0);
    }
  });

  it("runs a pipe of its own zone past the service points", () => {
    const serving = new Map(routes.map((r) => [r.name, pipes.filter((p) => p.serves === r.routeCode)]));
    const missed = (maxM: number) => accounts.filter((a) => !nearestPipe({ lat: Number(a.latitude), lng: Number(a.longitude) }, serving.get(a.route)!, maxM));
    // Neighbouring zones' squares overlap at some corners, where the lateral stops at the zone's edge.
    expect(missed(50).length / accounts.length).toBeLessThan(0.01);
    expect(missed(150)).toEqual([]);
  });
});
