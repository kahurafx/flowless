// Map changes waiting for the office (G-02; U-908, U-909, U-1007): jobs whose edits sit on the job's branch,
// made by the field staff and approved (or still waiting) by the supervisor. Posting is left to the tester. A job
// that is finished, or that a tester returned, is left alone.
import type { Point } from "../network-plan";
import { scenarioId } from "../scenarios-plan";
import { networkId, SPARE } from "./network";
import type { Uat } from "./shared";

type Tech = Awaited<ReturnType<Uat["ctx"]["as"]>>;

interface BranchJob {
  key: string;
  title: string;
  kind: "asset_update" | "asset_capture" | "connection_capture";
  /** Who edits and submits. Only the GIS engineer may delete. */
  by: "mwaura" | "waithaka";
  approve: boolean;
  assetId?: string;
  location?: Point;
  edits: (editor: Tech, branch: string) => Promise<void>;
}

const near = (p: Point, dLat: number, dLng: number): Point => ({ lat: Number((p.lat + dLat).toFixed(6)), lng: Number((p.lng + dLng).toFixed(6)) });
const newId = (key: string) => scenarioId(`branch:${key}`);

export async function seedBranches(uat: Uat): Promise<void> {
  const { ctx, source, sheet } = uat;
  const { api } = ctx;
  const zone = (index: number) => source.plan.routes[index]!.zoneCode;
  const nodeAt = async (key: string) => api.gis.nodes.byId({ id: networkId("node", key) });

  /** A new junction on a short pipe from an existing node. */
  const extend = async (editor: Tech, branch: string, key: string, fromId: string, type: "junction" | "hydrant", name: string, location: Point) => {
    const from = await editor.gis.nodes.byId({ id: fromId, branch });
    const id = newId(`${key}:node`);
    await editor.gis.nodes.create({ id, branch, type, name, location, condition: "good" });
    await editor.gis.pipes.create({ id: newId(`${key}:pipe`), branch, fromNodeId: fromId, toNodeId: id, path: [from.location, location], diameterMm: 50, material: "hdpe", condition: "good" });
  };

  const clash = { id: networkId("node", `${zone(4)}:valve-north`) };
  const surveyed = `${zone(3)}:end10E`;
  const captureFrom = `${zone(5)}:end00W`;
  const goneNode = `${zone(8)}:hydrant-north`;
  const gonePipe = `${zone(8)}:row10>${goneNode}`;
  const connectionEnd = `${zone(9)}:end05E`;

  const jobs: BranchJob[] = [
    {
      key: "post",
      title: `Add a hydrant and record a worn junction in ${zone(3)}`,
      kind: "asset_update",
      by: "mwaura",
      approve: true,
      assetId: networkId("node", surveyed),
      edits: async (editor, branch) => {
        const found = await editor.gis.nodes.byId({ id: networkId("node", surveyed), branch });
        const condition = found.condition === "poor" ? "fair" : "poor";
        if (found.branch !== branch) await editor.gis.nodes.update({ id: found.id, branch, baseVersionId: found.versionId, patch: { condition } });
        await extend(editor, branch, "post", found.id, "hydrant", `${zone(3)} new hydrant`, near(found.location, 0.0002, 0.00025));
      },
    },
    {
      key: "conflict",
      title: `Close and re-assess the ${zone(4)} north section valve`,
      kind: "asset_update",
      by: "mwaura",
      approve: true,
      assetId: clash.id,
      edits: async (editor, branch) => {
        const found = await editor.gis.nodes.byId({ id: clash.id, branch });
        if (found.branch !== branch) await editor.gis.nodes.update({ id: found.id, branch, baseVersionId: found.versionId, patch: { isOpen: false, condition: found.condition === "poor" ? "fair" : "poor" } });
      },
    },
    {
      key: "mobile",
      title: `Capture a new branch main end in ${zone(5)}`,
      kind: "asset_capture",
      by: "mwaura",
      approve: true,
      location: near((await nodeAt(captureFrom)).location, -0.0002, -0.0002),
      edits: async (editor, branch) => {
        const from = await editor.gis.nodes.byId({ id: networkId("node", captureFrom), branch });
        await extend(editor, branch, "mobile", from.id, "junction", `${zone(5)} new junction`, near(from.location, -0.0002, -0.0002));
      },
    },
    {
      key: "delete",
      title: `Remove the abandoned hydrant in ${zone(8)}`,
      kind: "asset_update",
      by: "waithaka",
      approve: true,
      assetId: networkId("node", goneNode),
      edits: async (editor, branch) => {
        // A pipe goes before the node it ends on; one already deleted on the branch is not found there.
        for (const [kind, id] of [["pipes", networkId("pipe", gonePipe)], ["nodes", networkId("node", goneNode)]] as const) {
          const found = await editor.gis[kind].byId({ id, branch }).catch(() => null);
          if (found) await editor.gis[kind].delete({ id, branch, baseVersionId: found.versionId });
        }
      },
    },
    {
      key: "waiting",
      title: `Capture a new connection in ${zone(9)}`,
      kind: "connection_capture",
      by: "mwaura",
      approve: false,
      location: near((await nodeAt(connectionEnd)).location, 0.0002, 0.0001),
      edits: async (editor, branch) => {
        const end = await editor.gis.nodes.byId({ id: networkId("node", connectionEnd), branch });
        const pipeId = networkId("pipe", `${zone(9)}:row05>${connectionEnd}`);
        await editor.gis.connections.create({ id: newId("waiting:connection"), branch, connectionNumber: "BWP-NEW-001", location: near(end.location, 0.0002, 0.0001), pipeId });
      },
    },
  ];

  const lines = new Map<string, string>();
  let conflictBranch: string | null = null;
  for (const job of jobs) {
    const id = scenarioId(`branch-job:${job.key}`);
    const find = async () => (await api.workOrders.list({ limit: 200 })).find((j) => j.id === id);
    let found = await find();
    if (!found) {
      await (await ctx.as("kimani")).workOrders.create({ id, title: job.title, kind: job.kind, assigneeId: ctx.userIds.get(job.by)!, ...(job.assetId ? { assetId: job.assetId } : {}), ...(job.location ? { location: { latitude: job.location.lat, longitude: job.location.lng } } : {}) });
      found = (await find())!;
    }
    // A returned job has been reviewed: it is the tester's now.
    if (found.status === "pending" || (found.status === "in_progress" && !found.reviewed)) {
      const editor = await ctx.as(job.by);
      const { branch } = await editor.workOrders.changeSet({ workOrderId: id });
      await job.edits(editor, branch);
      const sent = await editor.workOrders.transition({ eventId: scenarioId(`branch-job:${job.key}:submit`), workOrderId: id, action: { type: "submit", outcome: "done", note: "Mapped on site" } });
      if (sent.outcome === "rejected") throw new Error(`BWP UAT data: "${job.title}" could not be submitted (${sent.reason})`);
      found = (await find())!;
    }
    if (job.approve && found.status === "submitted") {
      const done = await (await ctx.as("kimani")).workOrders.review({ eventId: scenarioId(`branch-job:${job.key}:approve`), workOrderId: id, decision: "approve", note: "Checked against the photos and the map" });
      if (done.outcome === "rejected") throw new Error(`BWP UAT data: "${job.title}" could not be approved (${done.reason})`);
    }
    if (job.key === "conflict") conflictBranch = found.branch;
    lines.set(job.key, `${found.code} (branch ${found.branch}) "${job.title}"`);
  }

  // The live map changes after the branch was taken, in the same field: a conflict to resolve (U-908).
  const open = new Set((await api.gis.reconcile.branches()).map((b) => b.branch));
  if (conflictBranch && open.has(conflictBranch)) {
    const live = await api.gis.nodes.byId({ id: clash.id });
    const onBranch = await api.gis.nodes.byId({ id: clash.id, branch: conflictBranch });
    const versions = await api.gis.nodes.history({ id: clash.id });
    // Once only: the seed's creation and the branch edit are the only versions yet.
    if (versions.length === 2) {
      const condition = (["good", "fair", "critical"] as const).find((c) => c !== live.condition && c !== onBranch.condition)!;
      await (await ctx.as("waithaka")).gis.nodes.update({ id: clash.id, baseVersionId: live.versionId, patch: { condition } });
    }
  }
  // Capture jobs nobody has started, to work on the phone (U-1002 to U-1004): one per scenario that spends one.
  const captures: string[] = [];
  for (const [key, index] of [["phone-offline", 5], ["phone-resume", 6]] as const) {
    const id = scenarioId(`branch-job:${key}`);
    const find = async () => (await api.workOrders.list({ limit: 200 })).find((j) => j.id === id);
    if (!(await find())) {
      const at = (await nodeAt(`${zone(index)}:end00E`)).location;
      await (await ctx.as("kimani")).workOrders.create({ id, title: `Capture new assets in ${zone(index)}`, kind: "asset_capture", assigneeId: ctx.userIds.get("mwaura")!, location: { latitude: at.lat, longitude: at.lng } });
    }
    captures.push((await find())!.code);
  }
  await ctx.drain();

  sheet.add(["U-1002", "U-1003"], "mwaura", `Capture job ${captures[0]}, not started`);
  sheet.add("U-1004", "mwaura", `Capture job ${captures[1]}, not started`);
  sheet.add("U-908", "waithaka", `Map, Reconcile. Clean: ${lines.get("post")}. Conflict on the valve's condition: ${lines.get("conflict")}. With a deletion: ${lines.get("delete")}. Each can be posted once`);
  sheet.add("U-909", "waithaka", `Branch with a deleted hydrant and pipe: ${lines.get("delete")}. Restore a deletion on the live map: "${SPARE.name}" in the deleted list`);
  sheet.add("U-1007", "waithaka (kimani has no map posting, so no Review tab)", `Review, post ${lines.get("mobile")}`);
  sheet.add("U-1001", "waithaka", "The Review tab, with the branches listed under U-908 and U-1007");
  sheet.add("U-902", "kimani", `Also waiting: ${lines.get("waiting")}; posting it before approval answers "not approved"`);
}
