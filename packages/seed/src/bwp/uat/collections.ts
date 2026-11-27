// Collections (U-700 to U-709): the rules switched on with minimum balances high enough to keep the lists and
// the notices few, one evaluation, commitments, a dispute with its rebate waiting, a disconnection job, an
// office disconnection waiting for its final bill, and a write-off waiting for approval.
import { addDays, todayIn } from "@flowless/shared-types";
import { fromMinor } from "../balances";
import { scenarioId } from "../scenarios-plan";
import { octoberBill } from "./billing";
import { settle, type Uat } from "./shared";

/** Days overdue and the least overdue amount (minor units) of each stage. */
export const STAGES = [
  { key: "reminder", name: "Reminder", action: "reminder", minDaysOverdue: 7, minBalance: "200000" },
  { key: "final_notice", name: "Final notice", action: "final_notice", minDaysOverdue: 21, minBalance: "300000" },
  { key: "collector_visit", name: "Collector visit", action: "collector_task", minDaysOverdue: 30, minBalance: "350000" },
  { key: "disconnection", name: "Disconnection list", action: "disconnection_list", minDaysOverdue: 45, minBalance: "400000" },
] as const;
/** More than this and the first evaluation would flood the tester with messages and tasks. */
const NOTICE_CAP = 200;
const LIST_CAP = 150;

export async function seedCollections(uat: Uat): Promise<void> {
  const { ctx, picks, sheet } = uat;
  const { api } = ctx;
  const c = picks.collections;
  const today = todayIn("Africa/Nairobi");

  const rules = (await api.config.list()).find((s) => s.key === "collections.rules")!;
  if (!(rules.value as { enabled?: boolean }).enabled) {
    await api.config.set({ key: rules.key, value: { enabled: true, stages: STAGES }, expectedVersion: rules.latestVersion, reason: "UAT: collections rules on" });
  }
  if (!(await api.collections.runs.list()).length) {
    const planned = await api.collections.runs.preview();
    const notices = planned.hits.filter((h) => h.action === "reminder" || h.action === "final_notice").length;
    const listed = planned.hits.filter((h) => h.action === "disconnection_list").length;
    // Checked before anything is raised or sent.
    if (notices > NOTICE_CAP || listed > LIST_CAP) throw new Error(`BWP UAT data: the rules would raise ${notices} notices and list ${listed} accounts, more than a tester should face`);
    await (await ctx.as("njoki")).collections.runs.evaluate({});
    await settle(ctx);
  }

  /** The account's open task on the disconnection list. */
  const listTask = async (number: string) => {
    const account = await uat.account(number);
    const task = (await api.collections.tasks.list({ accountId: account.id, limit: 20, offset: 0 })).find((t) => t.action === "disconnection_list" && (t.status === "open" || t.status === "in_progress"));
    return { account, task };
  };
  const mustList = async (number: string) => {
    const found = await listTask(number);
    if (!found.task) throw new Error(`BWP UAT data: account ${number} has no disconnection-list task; its overdue balance is below the stage`);
    return found.task;
  };

  /* ---------- commitments (U-703) ---------- */
  for (const [number, dueOn, startsOn, note] of [
    [c.commitmentGood, addDays(today, 14), undefined, "Promised to pay in two weeks"],
    [c.commitmentDefaulted, addDays(today, -10), addDays(today, -20), "Promised to pay, did not"],
  ] as const) {
    const account = await uat.account(number);
    if ((await api.collections.commitments.list({ accountId: account.id, limit: 5, offset: 0 })).length) continue;
    const njoki = await ctx.as("njoki");
    await njoki.collections.commitments.create({ id: scenarioId(`commitment:${number}`), accountId: account.id, kind: "single_promise", total: 100_000n, ...(startsOn ? { startsOn } : {}), installments: [{ dueOn, amount: 100_000n }], note });
    if (startsOn) await njoki.collections.commitments.check();
  }

  /* ---------- a dispute, partly upheld: the rebate waits for two approvals (U-706, U-707) ---------- */
  const disputed = await uat.account(c.dispute);
  const disputeId = scenarioId("dispute");
  const dispute = async () => (await api.collections.disputes.list({ accountId: disputed.id, limit: 5, offset: 0 }))[0];
  if (!(await dispute())) {
    const bill = await octoberBill(uat, disputed.id);
    await (await ctx.as("njoki")).collections.disputes.open({ id: disputeId, accountId: disputed.id, billDocumentId: bill.id, summary: "Customer says the October reading is not from their meter" });
  }
  if ((await dispute())!.status === "open") {
    const njoki = await ctx.as("njoki");
    if (!(await dispute())!.workOrderId) await njoki.collections.disputes.requestInspection({ id: disputeId, assigneeId: ctx.userIds.get("mwaura")! });
    await njoki.collections.disputes.recordFinding({ id: disputeId, eventId: scenarioId("dispute-finding"), finding: "Meter number on site differs from the one billed", meterCondition: "working" });
    await njoki.collections.disputes.decide({ id: disputeId, outcome: "partly", rebate: { kind: "percent", bp: 2500 }, reasonCode: "METER_FAULT", note: "A quarter of the bill is waived" });
  }

  /* ---------- a disconnection job, left open (U-705, work orders) ---------- */
  const job = await uat.account(c.disconnectionJob);
  if (!(await api.collections.requests.list({ accountId: job.id })).length) {
    const task = await mustList(job.number);
    await (await ctx.as("gathoni")).collections.disconnection.raiseJobs({ taskIds: [task.id], assigneeId: ctx.userIds.get("mwaura")! });
  }

  /* ---------- an office disconnection with no final dial: the final bill waits (U-709) ---------- */
  const office = await uat.account(c.finalBillPending);
  if (!(await api.collections.requests.list({ accountId: office.id })).length) {
    const task = await mustList(office.number);
    await (await ctx.as("gathoni")).collections.disconnection.recordManual({ id: scenarioId("office-disconnection"), taskId: task.id, reason: "Supply cut at the tap; the dial could not be read" });
  }

  /* ---------- a write-off waiting for approval (U-708) ---------- */
  const writeOff = await uat.account(c.writeOff);
  if (!(await api.collections.writeOffs.list({ accountId: writeOff.id })).length) {
    const position = await api.collections.writeOffs.position({ accountId: writeOff.id });
    await (await ctx.as("gathoni")).collections.writeOffs.request({ id: scenarioId("write-off"), kind: "write_off", accountId: writeOff.id, amount: position.balance, reasonCode: "UNCOLLECTABLE", note: "The customer left the area and cannot be traced" });
  }
  await settle(ctx);

  const list = await api.collections.disconnection.list({ limit: 2000 });
  const tasks = await api.collections.tasks.list({ limit: 500, offset: 0 });
  const owes = async (number: string) => fromMinor((await api.billing.balance({ accountId: (await uat.account(number)).id })).balance);

  sheet.add("U-700", "gathoni / njoki", `Ageing by zone, category and collector. Compare with account ${c.dispute}, which owes ${await owes(c.dispute)} (imported opening balances are shown apart from the buckets). Buckets depend on the as-of date: as of 28 November to 27 December 2026, 31-60 is October, 61-90 September, 90+ August, and 1-30 only what was raised on the seed day (from the day after); other dates: packages/seed/CLAUDE.md`);
  sheet.add("U-701", "njoki", `Collector tasks (njoki works zone Z-02): ${tasks.filter((t) => t.action === "collector_task").length} collector visits, ${list.eligible.length + list.excluded.length} on the disconnection list`);
  sheet.add("U-702", "gathoni", "The evaluation run the seed made; run another to see that nothing is raised twice");
  sheet.add("U-703", "njoki", `Good standing: account ${c.commitmentGood}. Defaulted: account ${c.commitmentDefaulted}`);
  sheet.add("U-704", "gathoni", `Excluded: commitment ${c.commitmentGood}, dispute ${c.dispute}, open reading disagreement ${c.disagreement}, pending payment claim ${c.claimed}. Eligible: ${list.eligible.length}`);
  sheet.add("U-705", "gathoni", `Raise a disconnection for account ${c.testerDisconnection}. A job already raised and left open: account ${c.disconnectionJob}`);
  sheet.add("U-706", "njoki", `Open a dispute for account ${c.testerDispute}. Already open with an inspection job: account ${c.dispute}`);
  sheet.add("U-707", "muthoni then gathoni", `The 25% rebate of the dispute on account ${c.dispute}`);
  sheet.add("U-708", "gathoni then muthoni", `Request one for account ${c.testerWriteOff} (the accountant cannot request). Waiting for muthoni: account ${c.writeOff}`);
  sheet.add("U-709", "gathoni", `Pending final bill of account ${c.finalBillPending} (disconnected in the office without a dial)`);
  sheet.add("U-111", "gathoni", `Terminate account ${c.testerTerminate}, which owes ${await owes(c.testerTerminate)}`);
}
