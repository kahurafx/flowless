// Field work: work orders in each state (U-900 to U-903), inventory with two crews' draws, serialized meters, a
// low-stock item and pipe charged to a job (U-800 to U-809), spare meters and a twice-missed visit (U-300,
// U-311, U-312). Nothing that needs a photo is finished: a dev database has no file storage.
import { addDays, todayIn } from "@flowless/shared-types";
import { scenarioId } from "../scenarios-plan";
import { settle, type Uat } from "./shared";

const SERIALS = ["BWP-STK-0001", "BWP-STK-0002", "BWP-STK-0003", "BWP-STK-0004", "BWP-STK-0005"];
const SPARES = ["BWP-SPARE-001", "BWP-SPARE-002", "BWP-SPARE-003"];
const CREWS = [
  { name: "Maintenance crew A", member: "mwaura" },
  { name: "Maintenance crew B", member: "waithaka" },
] as const;
export const CHARGED_JOB = "Replace the burst service pipe";

async function crewsAndJobs(uat: Uat): Promise<Map<string, string>> {
  const { ctx, picks } = uat;
  const { api } = ctx;
  const crews = new Map((await api.workOrders.crews.list()).map((c) => [c.name, c]));
  for (const { name, member } of CREWS) {
    const existing = crews.get(name);
    if (existing?.memberUserIds.length) continue;
    const kimani = await ctx.as("kimani");
    const crewId = existing?.id ?? (await kimani.workOrders.crews.create({ name })).id;
    await kimani.workOrders.crews.addMember({ crewId, userId: ctx.userIds.get(member)! });
  }
  const crewId = new Map((await api.workOrders.crews.list()).map((c) => [c.name, c.id]));
  const [crewA] = CREWS;

  const mwaura = ctx.userIds.get("mwaura")!;
  const day = 86_400_000;
  const zones = await api.hierarchy.areas({ includeArchived: false });
  const zone = (code: string) => zones.find((a) => a.code === code)!.id;
  const point = async (number: string) => (await uat.account(number)).servicePointId;
  type Create = Parameters<typeof api.workOrders.create>[0];
  const jobs: (Create & { key: string; then?: "hold" | "resume" | "complete" | "survey" })[] = [
    { key: "repair", title: "Leak at the meter box", kind: "repair", assetId: await point(picks.jobs.repair), priority: "urgent" },
    { key: "crew", title: "Check pressure complaint", kind: "inspection_general", assetId: await point(picks.jobs.crew), crewId: crewId.get(crewA.name)! },
    { key: "overdue", title: "Inspect a leaking stop tap", kind: "inspection_general", assetId: await point(picks.jobs.overdue), assigneeId: mwaura, dueAt: new Date(Date.now() - 2 * day) },
    { key: "hold", title: "Repair a broken meter box", kind: "repair", assetId: await point(picks.jobs.onHold), assigneeId: mwaura, then: "hold" },
    { key: "progress", title: "Investigate low pressure", kind: "inspection_general", assetId: await point(picks.jobs.inProgress), assigneeId: mwaura, then: "resume" },
    { key: "done", title: "Verify the meter seal", kind: "inspection_general", assetId: await point(picks.jobs.completed), assigneeId: mwaura, then: "complete" },
    { key: "survey-1", title: "Survey zone Z-01 for leaks", kind: "survey", areaId: zone("Z-01"), assigneeId: mwaura, then: "survey" },
    { key: "survey-2", title: "Survey zone Z-02 for illegal connections", kind: "survey", areaId: zone("Z-02"), assigneeId: mwaura, then: "survey" },
    { key: "materials", title: CHARGED_JOB, kind: "inspection_general", assetId: await point(picks.jobs.materials), assigneeId: mwaura },
    { key: "tester-materials", title: "Extend a service line", kind: "inspection_general", assetId: await point(picks.jobs.testerMaterials), assigneeId: mwaura },
  ];
  const ids = new Map<string, string>();
  const existing = new Map((await api.workOrders.list({ limit: 200 })).map((j) => [j.id, j]));
  for (const { key, then, ...input } of jobs) {
    const id = scenarioId(`job:${key}`);
    ids.set(key, id);
    let job = existing.get(id);
    if (!job) job = await (await ctx.as("kimani")).workOrders.create({ ...input, id });
    if (!then || job.status !== "pending") continue;
    const technician = await ctx.as("mwaura");
    const act = async (step: string, action: Parameters<typeof technician.workOrders.transition>[0]["action"]) => {
      const settled = await technician.workOrders.transition({ eventId: scenarioId(`job:${key}:${step}`), workOrderId: id, action });
      if (settled.outcome === "rejected") throw new Error(`BWP UAT data: ${step} of job "${input.title}" was refused (${settled.reason})`);
    };
    if (then === "hold" || then === "resume") await act("hold", { type: "hold", reason: "Waiting for materials", note: "" });
    if (then === "resume") await act("resume", { type: "resume" });
    if (then === "complete") await act("complete", { type: "complete", outcome: "done", note: "Seal intact" });
    if (then === "survey") await act("submit", { type: "submit", outcome: "done", note: "Walked the zone", capture: { summary: "Two leaks at saddle joints, marked on site" } });
  }
  await ctx.drain();
  return ids;
}

async function inventory(uat: Uat, jobs: ReadonlyMap<string, string>): Promise<void> {
  const { ctx } = uat;
  const { api } = ctx;
  const stores = new Map((await api.inventory.stores.list()).map((s) => [s.code, s.id]));
  for (const [code, name] of [["MAIN", "Main store"], ["DEPOT", "Gitithia depot"]] as const) {
    if (!stores.has(code)) stores.set(code, (await (await ctx.as("gitonga")).inventory.stores.create({ code, name })).id);
  }
  const main = stores.get("MAIN")!;
  const crews = new Map((await api.workOrders.crews.list()).map((c) => [c.name, c.id]));
  const [crewA, crewB] = CREWS.map((c) => ({ kind: "crew" as const, id: crews.get(c.name)! }));
  const owner = ctx.userIds.get("gitonga")!;
  type Item = Parameters<typeof api.inventory.items.create>[0];
  const items: Item[] = [
    { code: "PIPE-25", name: "HDPE pipe 25 mm", kind: "consumable", unit: "m", tracking: "quantity", meterModel: false, reorderLevel: "50", ownerUserId: owner, chargeItemCode: "materials", billable: true, pricingBasis: "sale_price", salePrice: 35_000n },
    { code: "PTFE-TAPE", name: "PTFE tape", kind: "consumable", unit: "each", tracking: "quantity", meterModel: false, reorderLevel: "30", ownerUserId: owner, chargeItemCode: null },
    { code: "SEALANT", name: "Pipe sealant", kind: "consumable", unit: "kg", tracking: "quantity", meterModel: false, reorderLevel: "5", ownerUserId: owner, chargeItemCode: null },
    { code: "VALVE-GATE-25", name: "Gate valve 25 mm", kind: "fitting", unit: "each", tracking: "quantity", meterModel: false, reorderLevel: "10", ownerUserId: owner, chargeItemCode: null },
    { code: "MTR-DN15", name: "DN15 water meter", kind: "fitting", unit: "each", tracking: "serial", meterModel: true, reorderLevel: "2", ownerUserId: owner, chargeItemCode: null },
  ];
  const have = new Map((await api.inventory.items.list({ limit: 200, offset: 0 })).map((i) => [i.code, i.id]));
  for (const item of items) if (!have.has(item.code)) have.set(item.code, (await (await ctx.as("gitonga")).inventory.items.create(item)).id);
  const item = (code: string) => have.get(code)!;

  // Every movement has a derived id and replays, so a stopped run can be repeated; the marker is the last one.
  const charged = async () => (await api.inventory.charges.list({})).some((c) => c.workOrderId === jobs.get("materials"));
  if (!(await charged())) {
    const setting = (await api.config.list()).find((s) => s.key === "inventory.materialCharging")!;
    if (!(setting.value as { enabled?: boolean }).enabled) {
      await api.config.set({ key: setting.key, value: { enabled: true, invoiceTypeCode: "materials", ownerUserId: owner }, expectedVersion: setting.latestVersion, reason: "UAT: charge billable material used on jobs" });
    }
    const keeper = await ctx.as("gitonga");
    const id = (key: string) => scenarioId(`stock:${key}`);
    const receive = (key: string, code: string, quantity: string, unitCost: bigint, storeId = main) => keeper.inventory.stock.receive({ id: id(key), itemId: item(code), storeId, quantity, unitCost });
    await receive("pipe-main", "PIPE-25", "400", 24_000n);
    await receive("pipe-depot", "PIPE-25", "120", 24_000n, stores.get("DEPOT")!);
    await receive("tape", "PTFE-TAPE", "200", 4_500n);
    await receive("sealant", "SEALANT", "40.000", 85_000n);
    // Below its reorder level of 10.
    await receive("valve", "VALVE-GATE-25", "6", 120_000n);
    await keeper.inventory.serials.register({ itemId: item("MTR-DN15"), storeId: main, units: SERIALS.map((serial) => ({ id: id(serial), serial, unitCost: 450_000n })) });
    await keeper.inventory.serials.issue({ id: id("serial-issue"), serial: SERIALS[0]!, holder: { kind: "user", id: ctx.userIds.get("mwaura")! } });
    // One consumable drawn by two crews from the same store, each using part of what it holds.
    await keeper.inventory.stock.issue({ id: id("sealant-a"), itemId: item("SEALANT"), storeId: main, holder: crewA!, quantity: "12.500" });
    await keeper.inventory.stock.issue({ id: id("sealant-b"), itemId: item("SEALANT"), storeId: main, holder: crewB!, quantity: "8.000" });
    await keeper.inventory.stock.consume({ id: id("sealant-a-used"), itemId: item("SEALANT"), from: { holder: crewA! }, quantity: "3.250" });
    await keeper.inventory.stock.consume({ id: id("sealant-b-used"), itemId: item("SEALANT"), from: { holder: crewB! }, quantity: "1.750" });
    await keeper.inventory.stock.issue({ id: id("pipe-a"), itemId: item("PIPE-25"), storeId: main, holder: crewA!, quantity: "30" });
    await keeper.inventory.stock.consume({ id: id("pipe-job"), itemId: item("PIPE-25"), from: { holder: crewA! }, quantity: "3", workOrderId: jobs.get("materials")! });
    await ctx.drain();
    await keeper.inventory.lowStock.check();
    await settle(ctx);
  }
}

async function metering(uat: Uat): Promise<void> {
  const { ctx, picks } = uat;
  const { api } = ctx;
  for (const serial of SPARES) {
    const found = (await api.metering.meters.list({ search: serial, limit: 5 })).meters;
    if (!found.length) await (await ctx.as("kimani")).metering.meters.register({ id: scenarioId(`meter:${serial}`), serial, model: "DN15", dialDigits: 5 });
  }
  const missed = await uat.account(picks.metering.missedVisits);
  const today = todayIn("Africa/Nairobi");
  if (!(await api.metering.attempts.list({ servicePointId: missed.servicePointId })).length) {
    const technician = await ctx.as("mwaura");
    for (const [i, back] of [2, 1].entries()) {
      await technician.metering.attempts.record({ id: scenarioId(`visit:${i}`), servicePointId: missed.servicePointId, outcome: "locked_premises", note: "Gate locked, nobody in", attemptedAt: new Date(`${addDays(today, -back)}T10:00:00+03:00`), cycleDate: addDays(today, -2) });
    }
    await settle(ctx);
  }
}

export async function seedField(uat: Uat): Promise<void> {
  const { picks, sheet } = uat;
  const jobs = await crewsAndJobs(uat);
  await inventory(uat, jobs);
  await metering(uat);

  sheet.add("U-900", "kimani", `Raise a leak repair. Existing: unassigned urgent repair (account ${picks.jobs.repair}), a job for ${CREWS[0].name} (account ${picks.jobs.crew})`);
  sheet.add("U-901", "mwaura", `Overdue (account ${picks.jobs.overdue}), on hold (account ${picks.jobs.onHold}), in progress (account ${picks.jobs.inProgress}), completed (account ${picks.jobs.completed}); the disconnection job of account ${picks.collections.disconnectionJob} (needs a photo)`);
  sheet.add("U-902", "kimani", "Two surveys wait for review: zones Z-01 and Z-02");
  sheet.add("U-800", "gitonga", "Stores MAIN and DEPOT; crews A and B hold sealant and pipe; VALVE-GATE-25 is under its reorder level");
  sheet.add(["U-801", "U-802", "U-804", "U-805", "U-808"], "gitonga", "Any item in store MAIN, for example PIPE-25 or PTFE-TAPE");
  sheet.add("U-803", "gitonga", `Issue to ${CREWS[0].name} or ${CREWS[1].name} and return part`);
  sheet.add("U-806", "gitonga", `Serial ${SERIALS[0]} (received, issued to mwaura); ${SERIALS.slice(1).join(", ")} in store. Install and removal appear once a meter job uses one`);
  sheet.add("U-807", "gitonga then kimani", `Already charged: job "${CHARGED_JOB}", account ${picks.jobs.materials}. To do: use PIPE-25 held by ${CREWS[0].name} on job "Extend a service line" (account ${picks.jobs.testerMaterials}), then finish it as mwaura`);
  sheet.add("U-809", "gitonga", "Low-stock exception of VALVE-GATE-25, owner gitonga; receive stock to clear it");
  sheet.add("U-300", "kimani", `Register your own meter, or install a spare: ${SPARES.join(", ")}`);
  sheet.add("U-311", "kimani", `Account ${picks.metering.missedVisits}: two missed visits, revisit and self-read prompt raised`);
  sheet.add("U-312", "kimani", `Replace the meter of account ${picks.metering.testerReplace} with a spare (${SPARES[0]})`);
}
