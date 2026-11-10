import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runJobs } from "../../../kernel/jobs";
import { jobs } from "../../../wiring";
import { expectCode, setupBillingEnv, type BillingEnv } from "./test-support";

/*
 * Phase 5 acceptance (P5-8). "A cycle cannot close with unexplained accounts", end to end through
 * the procedures and the job runner, including the database's own refusal when the procedure is
 * bypassed; and "two readings in one month" through the run. The other legacy failure modes have
 * their tests elsewhere; the table is in docs/build-plan.md (Phase 5 acceptance).
 */

let env: BillingEnv;
let schemeId: string;
const at = (iso: string) => new Date(`${iso}T08:00:00Z`);
const newRoute = async () => (await env.admin.hierarchy.createRoute({ code: `R-${randomUUID().slice(0, 6)}`, name: "Route" })).id;

async function account(routeId: string, readings: [string, number][], options: { meter?: boolean } = {}) {
  const customer = await env.admin.accounts.customers.create({ type: "person", name: `Holder ${randomUUID().slice(0, 6)}` });
  const acct = await env.admin.accounts.create({ customerId: customer.id, categoryId: env.categoryId });
  await env.admin.accounts.activate({ accountId: acct.id, reason: "Test", override: true });
  const sp = await env.admin.accounts.servicePoints.create({ accountId: acct.id, address: "Plot 1", schemeId, routeId, connectionStatus: "CONNECTED" });
  if (options.meter === false) return { accountId: acct.id };
  const meter = (await env.admin.metering.meters.register({ serial: `M-${randomUUID().slice(0, 8)}`, dialDigits: 5 })).meter;
  await env.admin.metering.installations.install({ meterId: meter.id, servicePointId: sp.id, installedAt: at("2024-12-01"), initialReading: { value: 100 } });
  for (const [date, value] of readings) await env.admin.metering.readings.record({ meterId: meter.id, value, readAt: at(date), source: "technician" });
  return { accountId: acct.id };
}

const drain = async () => {
  for (let i = 0; i < 50; i++) if ((await runJobs(env.t.app, jobs, { batch: 100 })).claimed === 0) return;
};

beforeAll(async () => {
  env = await setupBillingEnv({ metering: true });
  schemeId = (await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" })).id;
  const current = (await env.admin.config.list()).find((s) => s.key === "billing.policy");
  await env.admin.config.set({ key: "billing.policy", value: { ...(current?.value as object), usageInvoiceTypeCode: "water_bill" }, expectedVersion: current?.version ?? 0 });
  const review = (await env.admin.config.list()).find((s) => s.key === "billing.review");
  await env.admin.config.set({ key: "billing.review", value: { bulkApproveBelow: "1000000000", individualAbove: "2000000000", sampleRate: 0, sampleMinimum: 0 }, expectedVersion: review?.version ?? 0 });
});
afterAll(() => env?.t.stop());

describe("a cycle cannot close with unexplained accounts (B-04, Phase 5 done-when)", () => {
  it("is refused by the procedure and by the database until the last account is explained, then closes and locks", async () => {
    const route = await newRoute();
    const history: [string, number][] = [["2024-12-31", 105], ["2025-01-31", 115], ["2025-02-27", 125]];
    const billed = await account(route, history);
    const noBaseline = await account(route, []); // held: NO_BASELINE becomes an exception outcome
    const stuck = await account(route, history); // its job never runs: no outcome at all
    const cycleId = (await env.admin.billing.cycles.open({ routeId: route, period: "2025-02" })).cycle.id;
    for (const to of ["reading_window", "validation", "estimation", "calculation"] as const) await env.admin.billing.cycles.advance({ cycleId, to });

    // The runner finishes every account's job except the stuck one (a worker that has not got to it yet).
    await env.t.admin.execute(sql`update kernel.job set run_at = now() + interval '1 hour' where type = 'billing.bill_account' and payload->>'accountId' = ${stuck.accountId}`);
    await drain();
    const rows = Object.fromEntries((await env.admin.billing.cycles.accounts({ cycleId, limit: 50 })).rows.map((r) => [r.accountId, r.outcome]));
    expect(rows[billed.accountId]).toBe("billed");
    expect(rows[noBaseline.accountId]).toBe("exception");
    expect(rows[stuck.accountId]).toBeNull();

    await env.admin.billing.cycles.advance({ cycleId, to: "review" });
    await env.admin.billing.cycles.review.bulkApprove({ cycleId });
    for (const to of ["issue", "deliver", "completeness"] as const) await env.admin.billing.cycles.advance({ cycleId, to });

    // 1. The procedure names the unexplained account.
    await expectCode(env.admin.billing.cycles.close({ cycleId }), "PRECONDITION_FAILED", new RegExp(`1 of 3 expected accounts are unexplained.*${stuck.accountId}`));
    expect(await env.admin.billing.cycles.completeness({ cycleId })).toMatchObject({ complete: false, unexplained: 1 });

    // 2. Bypassing the procedure (the owner writes the close event itself) hits the database function.
    const [last] = await env.rows<{ seq: number }>(sql`select max(seq)::int as seq from billing.cycle_event where cycle_id = ${cycleId}`);
    const seq = last!.seq;
    await expect(
      env.t.admin.execute(sql`insert into billing.cycle_event (organization_id, cycle_id, seq, from_state, to_state, kind) values (${env.orgA}, ${cycleId}, ${seq + 1}, 'completeness', 'closed', 'close')`),
    ).rejects.toThrow();
    expect((await env.rows<{ state: string }>(sql`select state from billing.cycle where id = ${cycleId}`))[0]!.state).toBe("completeness");

    // 3. The worker gets to the last account; now every account is explained.
    await env.t.admin.execute(sql`update kernel.job set run_at = now() where type = 'billing.bill_account' and payload->>'accountId' = ${stuck.accountId}`);
    await drain();
    expect(await env.admin.billing.cycles.completeness({ cycleId })).toMatchObject({ complete: true, unexplained: 0 });
    expect(await env.admin.billing.cycles.close({ cycleId })).toMatchObject({ cycle: { state: "closed" } });

    // 4. Closed: the period is locked for its accounts and the database refuses late outcomes.
    await expectCode(env.admin.billing.invoices.issueUsage(env.usage(stuck.accountId) as never), "PRECONDITION_FAILED", /B-14/);
    await expect(env.t.admin.execute(sql`insert into billing.cycle_outcome (organization_id, cycle_id, account_id, outcome, reason) values (${env.orgA}, ${cycleId}, ${stuck.accountId}, 'excluded', 'late')`)).rejects.toThrow();
  });
});

describe("two readings in one month (B-05, B-12)", () => {
  it("bills the month once, from the later reading, and a rerun adds no second bill", async () => {
    const route = await newRoute();
    const acct = await account(route, [["2024-12-31", 105], ["2025-01-31", 115], ["2025-02-10", 120], ["2025-02-20", 125]]);
    const cycleId = (await env.admin.billing.cycles.open({ routeId: route, period: "2025-02" })).cycle.id;
    for (const to of ["reading_window", "validation", "estimation", "calculation"] as const) await env.admin.billing.cycles.advance({ cycleId, to });
    await drain();
    const docs = await env.rows<{ id: string }>(sql`select id from billing.document where account_id = ${acct.accountId} and kind = 'invoice'`);
    expect(docs).toHaveLength(1);
    const doc = await env.admin.billing.documents.get({ id: docs[0]!.id });
    const usage = doc.lines.find((l) => (l.calculation as { code?: string } | null)?.code === "USAGE");
    expect(Number(usage?.quantity)).toBe(10); // 125 - 115, not 120 - 115 and not both
    expect(await env.admin.billing.cycles.retry({ cycleId })).toMatchObject({ enqueued: 0 });
    // A manual second bill for the same month is refused as a duplicate period.
    const again = await env.admin.billing.invoices.issueUsage(env.usage(acct.accountId, { period: "2025-02", reading: { dial: 125 }, readings: [{ period: "2025-01", kind: "actual", dial: 115 }] }) as never);
    expect(again.outcome).not.toBe("issued");
  });
});
