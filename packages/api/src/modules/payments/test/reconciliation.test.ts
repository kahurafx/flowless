import { withTenant } from "@flowless/db";
import { activationConfigSchema, todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { systemEnv } from "../../../kernel/action-env";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { runJobs } from "../../../kernel/jobs";
import { jobs } from "../../../wiring";
import { activationSetting } from "../../accounts";
import { postPayment } from "../../billing";
import { ingestPayment, reconcileDay, scheduleReconciliation, setProviderReportSources, type IngestInput, type ProviderReportSource } from "..";
import type { ProviderRow } from "../reconcile-core";
import { expectCode, setupPaymentsEnv, type PaymentsEnv } from "./test-support";

/* P6-6: daily three-way reconciliation (P-08, NF-23, NF-24) on a private database. */

let env: PaymentsEnv;
let zone: string;
let day: string;
const MODULES = ["accounts", "tariffs", "billing", "payments"] as const;

beforeAll(async () => {
  env = await setupPaymentsEnv();
  await setEntitlements(env.t.app, env.orgA, [...MODULES]);
  await setEntitlements(env.t.app, env.orgB, [...MODULES]);
  const scheme = await env.admin.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" });
  zone = (await env.admin.hierarchy.createArea({ level: "zone", code: "Z1", name: "Zone 1", parentId: scheme.id })).id;
  const current = (await env.admin.config.list()).find((s) => s.key === activationSetting.key)!;
  await env.admin.config.set({
    key: activationSetting.key,
    value: activationConfigSchema.parse({ gates: { payment_threshold: { enabled: false }, meter_installed: { enabled: false }, initial_reading: { enabled: false } } }),
    expectedVersion: current.version,
  });
  day = todayIn("Africa/Nairobi");
});
let restore: (() => void) | undefined;
afterEach(() => restore?.());
afterAll(() => env?.t.stop());

let n = 0;
const ref = (p = "RC") => `${p}${(++n).toString().padStart(4, "0")}${randomUUID().slice(0, 4).toUpperCase()}`;

async function account() {
  const customer = await env.admin.accounts.customers.create({ type: "person", name: `Holder ${randomUUID().slice(0, 6)}`, contacts: [] });
  const a = await env.admin.accounts.create({ customerId: customer.id });
  await env.admin.accounts.activate({ accountId: a.id, reason: "Test" });
  await env.admin.accounts.servicePoints.create({ accountId: a.id, address: "Plot 1", location: { lat: -1.2, lng: 36.9 }, zoneId: zone, connectionStatus: "CONNECTED" });
  return a;
}

const ingest = (over: Partial<IngestInput> = {}) =>
  withTenant(env.t.app, env.orgA, (tx) => ingestPayment(systemEnv(tx, env.orgA), { channel: "bank", providerReference: ref(), amount: 50_000n, currency: "KES", payload: {}, ...over }));

const run = (sources: readonly ProviderReportSource[] | undefined, d = day) =>
  withTenant(env.t.app, env.orgA, (tx) => reconcileDay({ ...systemEnv(tx, env.orgA), actor: { userId: env.members.admin.userId } }, { day: d, trigger: "manual", ...(sources ? { sources } : {}) }));

/** A fake provider report covering `bank`. */
const fake = (rows: () => ProviderRow[], channels: ("bank" | "mpesa_c2b")[] = ["bank"]): ProviderReportSource => ({ name: "fake", report: async () => ({ channels, rows: rows() }) });
const bankRow = (reference: string, amount: bigint, over: Partial<ProviderRow> = {}): ProviderRow => ({ channel: "bank", reference, amount, currency: "KES", ...over });

const itemsOf = async (runId: string) =>
  env.rows<{ kind: string; provider_reference: string | null; payment_event_id: string | null; difference: string; accepted: boolean; key: string }>(
    sql`select kind, provider_reference, payment_event_id, difference::text, accepted, key from payments.reconciliation_item where run_id = ${runId} order by key`,
  );
const exceptionsFor = (reference: string) =>
  env.rows<{ type: string; status: string; owner_user_id: string | null; occurrences: number; dedupe_key: string }>(
    sql`select type, status, owner_user_id, occurrences, dedupe_key from kernel.exception where dedupe_key like ${`payments.recon:%`} and subject_ref = ${reference} order by raised_at`,
  );
const stateOf = async (eventId: string) => (await env.rows<{ to_state: string }>(sql`select to_state from payments.payment_transition where payment_event_id = ${eventId} order by step desc limit 1`))[0]!.to_state;

describe("provider side, Flowless side and ledger side", () => {
  it("with no provider report a card-less bank payment stays allocated (unverified) while cash reconciles on two sides", async () => {
    const a = await account();
    const bank = await ingest({ accountReference: a.number });
    const cash = await ingest({ channel: "cash", accountReference: a.number });
    const summary = await run([]);
    expect(summary.totals.providerTotal).toBeNull();
    const items = await itemsOf(summary.runId);
    expect(items.find((i) => i.payment_event_id === bank.eventId)?.kind).toBe("unverified");
    expect(items.find((i) => i.payment_event_id === cash.eventId)?.kind).toBe("matched");
    expect(await stateOf(bank.eventId)).toBe("allocated");
    expect(await stateOf(cash.eventId)).toBe("reconciled");
    expect((await env.events(env.orgA, "payments.payment_state_changed")).some((e) => e.paymentEventId === cash.eventId && e.toState === "reconciled")).toBe(true);
  });

  it("raises one typed exception per discrepancy, never duplicates on a re-run, and resolves when it clears", async () => {
    const a = await account();
    const good = await ingest({ accountReference: a.number });
    const missing = await ingest({ accountReference: a.number });
    const wrong = await ingest({ accountReference: a.number });
    const goodRef = (await refOf(good.eventId))!;
    const missingRef = (await refOf(missing.eventId))!;
    const wrongRef = (await refOf(wrong.eventId))!;
    const strayRef = ref("STRAY");
    let report: ProviderRow[] = [bankRow(goodRef, 50_000n), bankRow(wrongRef, 49_000n), bankRow(strayRef, 12_300n)];
    // Other bank payments from earlier tests in this database are not in this report: ignore them by reference.
    const first = await run([fake(() => report)]);
    expect(first.runNo).toBeGreaterThanOrEqual(1);
    expect(await stateOf(good.eventId)).toBe("reconciled");
    expect((await exceptionsFor(strayRef))[0]).toMatchObject({ type: "MISSED_CALLBACK", status: "open", owner_user_id: env.members.admin.userId });
    expect((await exceptionsFor(missingRef))[0]).toMatchObject({ type: "MISSING_AT_PROVIDER", status: "open" });
    expect((await exceptionsFor(wrongRef))[0]).toMatchObject({ type: "AMOUNT_MISMATCH", status: "open" });
    const items = await itemsOf(first.runId);
    expect(items.find((i) => i.provider_reference === wrongRef)).toMatchObject({ kind: "amount_mismatch", difference: "-1000" });
    expect(await stateOf(wrong.eventId)).toBe("allocated");

    // Re-run: same exceptions, no second one, no extra occurrence, a second run.
    const second = await run([fake(() => report)]);
    expect(second.runNo).toBe(first.runNo + 1);
    expect(second.exceptionsRaised).toBe(0);
    expect(await exceptionsFor(strayRef)).toHaveLength(1);
    expect((await exceptionsFor(strayRef))[0]!.occurrences).toBe(1);

    // The provider now reports the missing one and the right amount; the stray is gone (callback arrives as a payment).
    const stray = await ingest({ providerReference: strayRef, amount: 12_300n, accountReference: a.number });
    report = [bankRow(goodRef, 50_000n), bankRow(missingRef, 50_000n), bankRow(wrongRef, 50_000n), bankRow(strayRef, 12_300n)];
    const third = await run([fake(() => report)]);
    expect(third.exceptionsResolved).toBeGreaterThanOrEqual(3);
    for (const r of [missingRef, wrongRef, strayRef]) expect((await exceptionsFor(r))[0]!.status).toBe("resolved");
    for (const id of [missing.eventId, wrong.eventId, stray.eventId]) expect(await stateOf(id)).toBe("reconciled");
    // Items stay as history: three runs of the day, each with its own items.
    expect(Number((await env.rows<{ n: string }>(sql`select count(*) as n from payments.reconciliation_run where day = ${day}`))[0]!.n)).toBeGreaterThanOrEqual(3);
  });

  it("explains a fee difference by the organization's fee rule (configuration) and flags a repeat that differs", async () => {
    await env.admin.config.set({
      key: "payments.reconciliation",
      value: { feeRules: { bank: { bps: 100, fixed: 0 } }, toleranceMinor: 0, autoReconcile: true },
      expectedVersion: (await env.admin.config.list()).find((s) => s.key === "payments.reconciliation")!.version,
    });
    const a = await account();
    const p = await ingest({ accountReference: a.number, amount: 100_000n });
    const pRef = (await refOf(p.eventId))!;
    const repeat = await ingest({ providerReference: pRef, amount: 90_000n, accountReference: a.number });
    expect(repeat.outcome).toBe("duplicate");
    const s = await run([fake(() => [bankRow(pRef, 99_000n)])]);
    const items = await itemsOf(s.runId);
    expect(items.find((i) => i.provider_reference === pRef && i.kind === "fees")).toMatchObject({ difference: "-1000" });
    expect((await exceptionsFor(pRef)).map((e) => e.type).sort()).toEqual(["DUPLICATE_PAYMENT", "PROVIDER_FEES"]);
  });

  it("finds ledger discrepancies: allocated without a posting, and a posting without a payment", async () => {
    const a = await account();
    // An allocated payment whose ledger posting never happened: written straight to the tables (as a bug or a restore would leave it).
    const eventId = randomUUID();
    const reference = ref("NOLEDGER");
    await env.t.admin.execute(sql`insert into payments.payment_event (id, organization_id, channel, provider_reference, amount, currency, payload, occurred_at) values (${eventId}, ${env.orgA}, 'cash', ${reference}, 7000, 'KES', '{}', now())`);
    await env.t.admin.execute(sql`insert into payments.payment_transition (organization_id, payment_event_id, step, from_state, to_state, account_id, transaction_id, source) values
      (${env.orgA}, ${eventId}, 1, null, 'received', null, null, 'system'),
      (${env.orgA}, ${eventId}, 2, 'received', 'matched', ${a.id}, null, 'system'),
      (${env.orgA}, ${eventId}, 3, 'matched', 'allocated', ${a.id}, ${randomUUID()}, 'system')`);
    // A posting for a payment event that does not exist.
    const ghost = randomUUID();
    await withTenant(env.t.app, env.orgA, (tx) => postPayment(tx, env.orgA, { accountId: a.id, amount: 3_300n, currency: "KES", paymentEventId: ghost, receivedOn: day, reference: "GHOST" }));
    const s = await run([]);
    const items = await itemsOf(s.runId);
    expect(items.find((i) => i.payment_event_id === eventId)).toMatchObject({ kind: "ledger_missing", difference: "-7000" });
    expect(items.find((i) => i.payment_event_id === ghost)).toMatchObject({ kind: "ledger_orphan", difference: "3300" });
    expect(await stateOf(eventId)).toBe("allocated");
    const types = await env.rows<{ type: string; status: string }>(sql`select type, status from kernel.exception where dedupe_key in (${`payments.recon:${day}:ledger_missing:${eventId}`}, ${`payments.recon:${day}:ledger_orphan:${ghost}`})`);
    expect(types).toEqual([{ type: "LEDGER_PAYMENT_MISMATCH", status: "open" }, { type: "LEDGER_PAYMENT_MISMATCH", status: "open" }]);
    // Ledger discrepancies cannot be accepted.
    await expectCode(env.admin.payments.reconciliation.accept({ day, itemKey: `ledger_missing:${eventId}`, reason: "Fine" }), "PRECONDITION_FAILED");
  });

  it("a failing provider report is a visible exception and the run still happens", async () => {
    const boom: ProviderReportSource = { name: "boom", report: async () => { throw new Error("statement store unreachable"); } };
    const s = await run([boom]);
    expect(s.sourceErrors).toEqual([{ name: "boom", error: "statement store unreachable" }]);
    const [ex] = await env.rows<{ type: string; status: string }>(sql`select type, status from kernel.exception where dedupe_key = ${`payments.recon_source:boom:${day}`}`);
    expect(ex).toEqual({ type: "JOB_FAILURE", status: "open" });
    await run([{ name: "boom", report: async () => null }]);
    const [after] = await env.rows<{ status: string }>(sql`select status from kernel.exception where dedupe_key = ${`payments.recon_source:boom:${day}`}`);
    expect(after!.status).toBe("resolved");
  });
});

async function refOf(eventId: string) {
  return (await env.rows<{ provider_reference: string }>(sql`select provider_reference from payments.payment_event where id = ${eventId}`))[0]?.provider_reference;
}

describe("staff acceptance, procedures and permissions", () => {
  it("accepting a discrepancy needs a reason, is audited and once, resolves the exception and lets the payment reconcile on re-run", async () => {
    const a = await account();
    const p = await ingest({ accountReference: a.number, amount: 20_000n });
    const pRef = (await refOf(p.eventId))!;
    const sources = [fake(() => [bankRow(pRef, 19_000n)])];
    const s = await env.admin.payments.reconciliation.run({ day }).catch(() => null); // the registered sources are empty: provider side not compared
    expect(s).not.toBeNull();
    restore = setProviderReportSources(sources);
    const ran = await env.admin.payments.reconciliation.run({ day });
    const key = `amount_mismatch:bank:${pRef}`;
    const detail = await env.admin.payments.reconciliation.get({ runId: ran.runId, problemsOnly: true });
    const item = detail.items.find((i) => i.key === key)!;
    expect(item).toMatchObject({ kind: "amount_mismatch", exception: { status: "open", ownerUserId: env.members.admin.userId } });
    expect(item.exception!.ageHours).toBeGreaterThanOrEqual(0);

    await expectCode(env.admin.payments.reconciliation.accept({ day, itemKey: key, reason: " " }), "BAD_REQUEST");
    await expectCode(env.cashier().payments.reconciliation.accept({ day, itemKey: key, reason: "Provider rounding" }), "FORBIDDEN");
    await env.accountant().payments.reconciliation.accept({ day, itemKey: key, reason: "Provider rounding agreed with finance" });
    await expectCode(env.admin.payments.reconciliation.accept({ day, itemKey: key, reason: "Again" }), "CONFLICT");
    expect((await exceptionsFor(pRef))[0]).toMatchObject({ status: "resolved" });
    const audit = await env.rows<{ reason: string }>(sql`select reason from kernel.audit_log where action = 'payments.reconciliation_accepted' and organization_id = ${env.orgA}`);
    expect(audit.map((r) => r.reason)).toContain("Provider rounding agreed with finance");

    await env.admin.payments.reconciliation.run({ day });
    expect(await exceptionsFor(pRef)).toHaveLength(1); // not raised again
    expect(await stateOf(p.eventId)).toBe("reconciled");
  });

  it("lists runs, shows the daily summary and keeps tenants apart", async () => {
    const runs = await env.admin.payments.reconciliation.runs({});
    expect(runs.length).toBeGreaterThan(0);
    expect(runs[0]!.day).toBe(day);
    const summary = await env.admin.payments.reconciliation.summary({});
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ day, discrepancies: expect.any(Number), openExceptions: expect.any(Number) });
    await expectCode(env.admin.payments.reconciliation.get({ runId: randomUUID() }), "NOT_FOUND");
    await expectCode(env.admin.payments.reconciliation.run({ day: "2999-01-01" }), "BAD_REQUEST");
    // B cannot read A's run, and an unlicensed organization sees nothing of the module.
    await expectCode(env.outsider().payments.reconciliation.get({ runId: runs[0]!.id }), "NOT_FOUND");
    await expectCode(env.bare().payments.reconciliation.runs({}), "NOT_FOUND");
  });

  it("history is append-only for the app role", async () => {
    await expect(env.t.app.execute(sql`update payments.reconciliation_run set run_no = run_no`)).rejects.toThrow();
    await expect(withTenant(env.t.app, env.orgA, (tx) => tx.execute(sql`update payments.reconciliation_item set accepted = true`))).rejects.toThrow();
    await expect(withTenant(env.t.app, env.orgA, (tx) => tx.execute(sql`delete from payments.reconciliation_resolution`))).rejects.toThrow();
  });
});

describe("the daily job and the report", () => {
  it("schedules yesterday once per organization and runs as a job", async () => {
    const now = new Date();
    const first = await scheduleReconciliation(env.t.app, now);
    expect(first).toBeGreaterThanOrEqual(1);
    expect(await scheduleReconciliation(env.t.app, now)).toBe(0);
    const ran = await runJobs(env.t.app, jobs);
    expect(ran.claimed).toBeGreaterThanOrEqual(1);
    expect(ran.failed).toBe(0);
    const [queued] = await env.rows<{ status: string; payload: { day: string } }>(sql`select status, payload from kernel.job where type = 'payments.reconcile_day' and organization_id = ${env.orgA}`);
    expect(queued!.status).toBe("done");
    const [rrun] = await env.rows<{ trigger: string }>(sql`select trigger from payments.reconciliation_run where organization_id = ${env.orgA} and day = ${queued!.payload.day}`);
    expect(rrun!.trigger).toBe("schedule");
  });

  it("the summary report runs and exports", async () => {
    const result = await env.admin.reports.run({ key: "payments.reconciliation_summary", params: {} });
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows[0]).toHaveProperty("difference");
    const items = await env.admin.reports.run({ key: "payments.reconciliation_items", params: { kind: "amount_mismatch" } });
    expect(items.rows.every((r) => r.kind === "amount_mismatch")).toBe(true);
    const csv = await env.admin.reports.export({ key: "payments.reconciliation_summary", params: {}, format: "csv" });
    expect(csv.filename).toMatch(/\.csv$/);
  });
});
