// The map (U-903 to U-910, G-01 to G-03): the made-up network of `network-plan.ts` on the live map, as the GIS
// engineer, with its DMA boundaries, tiers, subnetworks and a service connection for every connected account and
// standpipe, linked both ways to its service point. Every record has a derived id, so a stopped run carries on
// and a record a tester changed or deleted is left alone.
import { nearestPipe } from "@flowless/network";
import { pool } from "../history";
import { buildNetwork, type Network, type Point } from "../network-plan";
import { CENTRE } from "../plan";
import { scenarioId } from "../scenarios-plan";
import { seedStandpipes } from "./nrw";
import type { Uat } from "./shared";

export const networkId = (kind: "structure" | "node" | "pipe" | "connection", key: string) => scenarioId(`net:${kind}:${key}`);

const ENGINEER = "waithaka";

async function assets(uat: Uat, net: Network): Promise<void> {
  const { ctx } = uat;
  const { gis } = ctx.api;
  const engineer = async () => (await ctx.as(ENGINEER)).gis;
  const idsOf = async (...lists: Promise<{ id: string }[]>[]) => new Set((await Promise.all(lists)).flat().map((r) => r.id));

  const tiers = new Map((await gis.tiers.list()).map((t) => [t.name, t.id]));
  for (const [name, order] of [["Transmission", 1], ["Distribution", 2], ["DMA", 3]] as const) {
    if (!tiers.has(name)) tiers.set(name, (await (await engineer()).tiers.create({ name, order })).id);
  }

  const structures = await idsOf(gis.structures.list(), gis.structures.deleted());
  await pool(net.structures.filter((s) => !structures.has(networkId("structure", s.key))), async (s) =>
    (await engineer()).structures.create({ id: networkId("structure", s.key), type: s.type, name: s.name, location: s.location, condition: s.condition }),
  );
  const nodes = await idsOf(gis.nodes.list(), gis.nodes.deleted());
  await pool(net.nodes.filter((n) => !nodes.has(networkId("node", n.key))), async (n) =>
    (await engineer()).nodes.create({
      id: networkId("node", n.key),
      type: n.type,
      name: n.name,
      location: n.location,
      condition: n.condition,
      isOpen: n.isOpen,
      structureId: n.structureKey ? networkId("structure", n.structureKey) : null,
    }),
  );
  const pipes = await idsOf(gis.pipes.list(), gis.pipes.deleted());
  await pool(net.pipes.filter((p) => !pipes.has(networkId("pipe", p.key))), async (p) =>
    (await engineer()).pipes.create({
      id: networkId("pipe", p.key),
      fromNodeId: networkId("node", p.from),
      toNodeId: networkId("node", p.to),
      path: p.path,
      diameterMm: p.diameterMm,
      material: p.material,
      condition: p.condition,
    }),
  );

  const areas = await ctx.api.hierarchy.areas({ includeArchived: false });
  const drawn = new Set((await gis.dmas.list()).map((d) => d.id));
  for (const dma of net.dmas) {
    const area = areas.find((a) => a.code === dma.code);
    if (!area) throw new Error(`BWP UAT data: no DMA area ${dma.code}`);
    // A DMA a tester removed has history: leave it removed.
    if (drawn.has(area.id) || (await gis.dmas.history({ id: area.id }).then(() => true, () => false))) continue;
    await (await engineer()).dmas.create({
      areaId: area.id,
      color: { "DMA-01": "#2563eb", "DMA-02": "#16a34a", "DMA-03": "#d97706" }[dma.code] ?? "#6b7280",
      tierId: tiers.get("DMA")!,
      inletMeterId: networkId("node", dma.inletKey),
      boundaryValveIds: dma.boundaryValveKeys.map((k) => networkId("node", k)),
      ring: dma.ring,
    });
  }

  const subnetworks = new Map((await gis.subnetworks.list()).map((s) => [s.name, s]));
  for (const s of net.subnetworks) {
    let found = subnetworks.get(s.name);
    found ??= await (await engineer()).subnetworks.create({ name: s.name, tierId: tiers.get(s.tier)!, controllerNodeId: networkId("node", s.controllerKey) });
    if (!found.lastValidatedAt) await (await engineer()).subnetworks.validate({ id: found.id });
  }

  // One deleted record on the live map, to look at and restore (U-909). Deleted once: a restored one stays.
  const spare = networkId("structure", SPARE.key);
  if (!(await gis.structures.deleted()).some((s) => s.id === spare)) {
    if (!(await gis.structures.list()).some((s) => s.id === spare)) {
      await (await engineer()).structures.create({ id: spare, type: "chamber", name: SPARE.name, location: SPARE.location, condition: "poor" });
    }
    const versions = await gis.structures.history({ id: spare });
    if (versions.length === 1) {
      const head = await gis.structures.byId({ id: spare });
      await (await engineer()).structures.delete({ id: spare, baseVersionId: head.versionId });
    }
  }
}

export const SPARE = { key: "spare-chamber", name: "Old valve chamber (empty)", location: { lat: Number((CENTRE.lat + 0.0012).toFixed(6)), lng: Number((CENTRE.lng - 0.0012).toFixed(6)) } };

/** A connection per account that has a supply (and per standpipe), on the nearest pipe of its zone. */
async function connections(uat: Uat, net: Network, standpipes: readonly { number: string; routeCode: string }[]): Promise<number> {
  const { ctx, source } = uat;
  const { api } = ctx;
  const routeCode = new Map(source.plan.routes.map((r) => [r.name, r.routeCode]));
  const serving = new Map<string, { id: string; path: Point[] }[]>();
  for (const p of net.pipes) {
    if (p.serves) serving.set(p.serves, [...(serving.get(p.serves) ?? []), { id: networkId("pipe", p.key), path: p.path }]);
  }
  const wanted = [
    ...source.plan.accounts.filter((a) => a.status.commercial !== "pending_payment").map((a) => ({ number: a.number, routeCode: routeCode.get(a.route)! })),
    ...standpipes,
  ];
  const have = new Set([...(await api.gis.connections.list()), ...(await api.gis.connections.deleted())].map((c) => c.id));
  const missing = wanted.filter((w) => !have.has(networkId("connection", w.number)));
  let made = 0;
  await pool(missing, async ({ number, routeCode: route }) => {
    const point = (await api.accounts.get({ number })).servicePoints[0];
    // No GPS point (the data-quality accounts): nothing to draw.
    if (!point?.location) return;
    const id = networkId("connection", number);
    const pipe = nearestPipe(point.location, serving.get(route) ?? [], 1_000);
    // The account's side first: if the run stops here, the connection is still missing and both are done again.
    if (!point.gisConnectionId) await api.accounts.servicePoints.update({ id: point.id, patch: { gisConnectionId: id } });
    await (await ctx.as(ENGINEER)).gis.connections.create({ id, connectionNumber: `BWP-${number}`, location: point.location, servicePointId: point.id, pipeId: pipe?.pipeId ?? null });
    made += 1;
  });
  return made;
}

export async function seedNetwork(uat: Uat): Promise<void> {
  const { ctx, source, sheet } = uat;
  const net = buildNetwork(source.plan);
  // First, so they get connections too.
  const standpipes = await seedStandpipes(uat);
  await assets(uat, net);
  await connections(uat, net, standpipes);
  await ctx.drain();

  const zones = source.plan.routes;
  const dmaZone = zones[0]!.zoneCode;
  const bore = net.subnetworks[1]?.name;
  const node = (key: string) => `"${net.nodes.find((n) => n.key === key)!.name}" (/map?asset=${networkId("node", key)})`;
  const lateral = net.pipes.find((p) => p.from === `${dmaZone}:row09` && p.to === `${dmaZone}:end09E`)!;

  sheet.add("U-903", "kimani", "Work orders, Bulk: choose DMA-01, DMA-02 or DMA-03. No BWP user has both a zone limit and the right to raise jobs, so the out-of-scope check needs your own user (U-022)");
  sheet.add("U-904", "any user with the map (waithaka)", "Open /map: tank and borehole at the centre, twelve zones around it");
  sheet.add(["U-905", "U-906"], "waithaka", `For example ${node("tank")} or ${node(`${dmaZone}:inlet`)}`);
  sheet.add(
    "U-907",
    "waithaka",
    `The trace runs on the BWP network. Downstream from ${node(`${dmaZone}:inlet`)}: that DMA only. Upstream from ${node(`${dmaZone}:end09E`)}: back to the tank. Isolation of the pipe from "${dmaZone} junction 09" to "${dmaZone} end 09E" (/map?asset=${networkId("pipe", lateral.key)}): close the ${dmaZone} north section valve, no source stays connected, the connections north of it are listed`,
  );
  sheet.add("U-910", "waithaka", `Tiers Transmission, Distribution, DMA; DMA-01 to DMA-03 (each sealed); subnetworks "Bibirioni gravity system" and "${bore}"; ${net.nodes.length} nodes, ${net.pipes.length} pipes at seeding (U-908 posts add a few)`);
}
