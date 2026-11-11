import { withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { runJobs } from "../../../kernel/jobs";
import { createMemoryStorage } from "../../../kernel/storage";
import { createCaller } from "../../../root";
import { addMember, sessionOf, type Member } from "../../../test-support";
import { jobs } from "../../../wiring";
import { stageBatch } from "../stage";
import type { PipelineContext } from "../store";

/*
 * Phase 8 acceptance (M6): "A sample legacy export imports idempotently; balances reconcile; a parallel-run report
 * compares legacy and Flowless." One scenario over the whole sample set, in order: import every entity (tier B),
 * import it again (nothing new), reconcile (A1 reconciled, A2 accepted), NO_BASELINE scan, the parallel-run report
 * (Q-10) and replay verification (NF-61). The remaining describe blocks cover the report's edges.
 */

let t: TestDatabase;
let owner: Member;
let manager: Member;
let clerk: Member;
let ownerB: Member;
const memory = createMemoryStorage();
const as = (m: Member) => createCaller({ db: t.app, session: sessionOf(m), storage: memory.storage });
const A = (): PipelineContext => ({ organizationId: tenants.a.id, withTenant: (fn) => withTenant(t.app, tenants.a.id, fn) });
const MINOR = (n: number) => BigInt(Math.round(n * 100));

beforeAll(async () => {
  t = await startTestDatabase();
  await setEntitlements(t.app, tenants.a.id, ["migration", "accounts", "tariffs", "metering", "billing", "payments"]);
  await setEntitlements(t.app, tenants.b.id, ["migration", "accounts", "tariffs", "metering"]);
  owner = await addMember(t, tenants.a.id, "owner");
  manager = await addMember(t, tenants.a.id, "manager");
  clerk = await addMember(t, tenants.a.id, "clerk");
  ownerB = await addMember(t, tenants.b.id, "owner");
  for (const [code, prefix] of [["usage", "INV-"], ["adjustment", "ADJ-"]] as const) {
    await as(owner).tariffs.invoiceTypes.create({ code, name: code, appliesTo: "account", numbering: { prefix, width: 6, start: 1 } });
  }
});
afterAll(() => t?.stop());

/** The sample entities in the order Q-03 gives; the comparison file (Q-10) is imported on its own, last. */
const ENTITIES = ["hierarchy", "categories", "tariffs", "charge_items", "customers", "contacts", "accounts", "service_points", "meters", "last_readings", "opening_balances", "reading_history", "invoice_history", "payment_history", "adjustment_history"] as const;
const sample = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/sample/${name}.csv`, import.meta.url)));
const files = (names: readonly string[]) => Object.fromEntries(names.map((e) => [`${e}.csv`, sample(e)]));

async function upload(batchId: string, fileName: string, bytes: Uint8Array) {
  const id = randomUUID();
  const caller = as(owner);
  const { upload: up } = await caller.files.announce({ id, subjectKind: "import_batch", subjectId: batchId, fileName, mimeType: "text/csv", sizeBytes: bytes.length });
  memory.putBytes(up!.url.replace("memory://", ""), bytes);
  expect((await caller.files.confirm({ id })).problem).toBeNull();
}

async function importBatch(fileSet: Record<string, Uint8Array>, name: string) {
  const batchId = randomUUID();
  await as(owner).migration.batches.create({ id: batchId, name, tier: "B" });
  for (const [fileName, bytes] of Object.entries(fileSet)) await upload(batchId, fileName, bytes);
  await stageBatch(A(), memory.storage, batchId);
  await as(owner).migration.batches.validate({ batchId });
  expect(await runJobs(t.app, jobs)).toMatchObject({ failed: 0 });
  await as(owner).migration.batches.dryRun({ batchId });
  await as(owner).migration.batches.commit({ batchId, allowErrors: false });
  expect(await runJobs(t.app, jobs)).toMatchObject({ failed: 0 });
  expect((await as(owner).migration.batches.get({ batchId })).status).toBe("committed");
  return batchId;
}

const rows = <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) => t.admin.execute<T>(q);
const count = async (table: string, where = sql`true`) => (await rows<{ n: number }>(sql`select count(*)::int as n from ${sql.raw(table)} where organization_id = ${tenants.a.id} and ${where}`))[0]!.n;
const mapped = async (legacy: string) => (await rows<{ id: string }>(sql`select flowless_id as id from migration.legacy_map where entity = 'accounts' and legacy_id = ${legacy} and rolled_back_at is null and organization_id = ${tenants.a.id}`))[0]!.id;
const TABLES = ["accounts.customer", "accounts.account", "accounts.service_point", "metering.meter", "metering.reading", "billing.document", "billing.ledger_transaction", "billing.legacy_balance", "billing.legacy_adjustment", "payments.payment_event", "migration.legacy_map", "migration.legacy_comparison"];
const snapshot = async () => Object.fromEntries(await Promise.all(TABLES.map(async (tb) => [tb, await count(tb)] as const)));


describe("Phase 8 acceptance: import, reconcile, parallel run, replay", () => {
  it("imports the whole sample set (tier B) in order", async () => {
    const first = await importBatch(files(ENTITIES), "Sample export");
    expect((await as(owner).migration.batches.get({ batchId: first })).status).toBe("committed");
    expect((await snapshot())["accounts.account"]).toBe(6);
  });

  it("imports idempotently: the same export again creates nothing", async () => {
    const before = await snapshot();
    const outboxBefore = await count("kernel.outbox_event");
    const again = await importBatch(files(ENTITIES), "Sample export, again");
    expect(await snapshot()).toEqual(before);
    expect(await count("kernel.outbox_event")).toBe(outboxBefore);
    const rowsOf = await rows<{ status: string; n: number }>(sql`select status, count(*)::int as n from migration.staged_row where batch_id = ${again} group by status`);
    expect(rowsOf.every((r) => r.status === "skipped")).toBe(true);
  });

  it("reconciles: A1 reconciled, A2 short by 50.00 until the difference is accepted with a reason", async () => {
    const report = new Map((await as(owner).migration.reconciliation.report({})).rows.map((r) => [r.legacyId, r] as const));
    expect(report.get("A1")).toMatchObject({ status: "reconciled", difference: 0n });
    expect(report.get("A2")).toMatchObject({ status: "variance", difference: MINOR(50) });
    await as(owner).migration.reconciliation.accept({ idempotencyKey: "accept-a2-acceptance", accountId: await mapped("A2"), reason: "Accepted after review of the legacy ledger", expectedDifference: "5000" });
    const after = new Map((await as(owner).migration.reconciliation.report({})).rows.map((r) => [r.legacyId, r] as const));
    expect(after.get("A2")).toMatchObject({ status: "variance_accepted", difference: 0n });
  });

  it("scans for NO_BASELINE: nothing is held while every billable meter has its last reading", async () => {
    expect((await as(owner).migration.baseline.scan()).held).toEqual([]);
  });

  it("imports the legacy comparison file and writes nothing to billing data (Q-10)", async () => {
    const before = await snapshot();
    const outbox = await count("kernel.outbox_event");
    const auditBilling = await count("kernel.audit_log", sql`action like 'billing.%' or action like 'payments.%'`);
    await importBatch(files(["parallel_run_legacy"]), "Parallel run, January and February");
    const after = await snapshot();
    expect(after["migration.legacy_comparison"]).toBe(4);
    expect({ ...after, "migration.legacy_comparison": 0, "migration.legacy_map": 0 }).toEqual({ ...before, "migration.legacy_comparison": 0, "migration.legacy_map": 0 });
    expect(await count("kernel.outbox_event")).toBe(outbox);
    expect(await count("kernel.audit_log", sql`action like 'billing.%' or action like 'payments.%'`)).toBe(auditBilling);
    expect(await as(owner).migration.parallelRun.periods()).toEqual([{ period: "2024-02", rows: 1, batches: 1 }, { period: "2024-01", rows: 3, batches: 1 }]);
  });

  it("compares legacy and Flowless for January: counts, closing balances and last-cycle billing with differences and statuses", async () => {
    const r = await as(owner).migration.parallelRun.report({ period: "2024-01" });
    const byLegacy = new Map(r.rows.map((x) => [x.legacyId, x] as const));
    expect([...byLegacy.keys()]).toEqual(["A1", "A2", "A3"]);
    // A1: identical billing and closing balance.
    expect(byLegacy.get("A1")).toMatchObject({
      accountNumber: "1008",
      billing: { status: "matched", difference: 0n, legacyBilled: MINOR(1300.5), flowlessBilled: MINOR(1300.5), reason: null },
      closing: { status: "matched", legacy: MINOR(2551), flowless: MINOR(2551) },
    });
    // A2: 0.40 less in Flowless, same units: inside the default tolerance, put down to rounding. Percentages are basis points.
    expect(byLegacy.get("A2")).toMatchObject({ billing: { status: "within_tolerance", difference: -40n, percentBp: 5, reason: "rounding", unitsDifference: 0n }, closing: { status: "matched" } });
    // A3 was billed by the legacy system and not by Flowless (dormant, imported): missing in Flowless.
    expect(byLegacy.get("A3")).toMatchObject({ billing: { status: "missing_flowless", difference: null, reason: "not_billed", legacyBilled: MINOR(150) }, closing: { status: "different" } });
    expect(r.counts.accounts).toEqual({ legacy: 3, flowless: 3 });
    expect(r.counts.invoices).toEqual({ legacy: 3, flowless: 2 });
    expect(r.counts.readings).toEqual({ legacy: 1, flowless: 1 });
    expect(r.counts.payments).toEqual({ legacy: 0, flowless: 0 });
    expect(r.summary).toMatchObject({ billing: { matched: 1, within_tolerance: 1, different: 0, missing_flowless: 1, missing_legacy: 0 }, legacyBilled: MINOR(1300.5 + 820.9 + 150), flowlessBilled: MINOR(1300.5 + 820.5), netDifference: -40n, absoluteDifference: 40n, reasons: { rounding: 1, not_billed: 1 } });
    expect(r.topDifferences).toMatchObject([{ legacyId: "A2", difference: -40n, reason: "rounding" }]);
  });

  it("shows an account missing in the legacy system, and one missing in Flowless, for February", async () => {
    const r = await as(owner).migration.parallelRun.report({ period: "2024-02" });
    const byLegacy = new Map(r.rows.map((x) => [x.legacyId, x] as const));
    expect(byLegacy.get("A1")).toMatchObject({ billing: { status: "missing_legacy", legacyBilled: null, flowlessBilled: MINOR(1020.5), flowlessUnits: "30.000000" } });
    expect(byLegacy.get("A5")).toMatchObject({ billing: { status: "missing_flowless", legacyBilled: MINOR(90) } });
    // Payments landed in Flowless in February (PAY1 and PAY3), and A1's invoice counts.
    expect(r.counts.payments.flowless).toBe(2);
    expect(r.counts.invoices).toEqual({ legacy: 1, flowless: 1 });
  });

  it("derives the report: running it again, or downloading it, changes and writes nothing", async () => {
    const before = [await snapshot(), await count("kernel.audit_log"), await count("kernel.outbox_event"), await count("kernel.exception")];
    const a = await as(owner).migration.parallelRun.report({ period: "2024-01" });
    const b = await as(owner).migration.parallelRun.report({ period: "2024-01" });
    expect(b).toEqual(a);
    const csv = await as(owner).migration.parallelRun.csv({ period: "2024-01" });
    expect([await snapshot(), await count("kernel.audit_log"), await count("kernel.outbox_event"), await count("kernel.exception")]).toEqual(before);
    expect(csv.fileName).toBe("parallel-run-2024-01.csv");
    expect(csv.csv.startsWith("﻿account,legacy_id,customer,billing_status,reason")).toBe(true);
    const lines = csv.csv.trim().split("\r\n");
    expect(lines).toHaveLength(4);
    expect(lines.find((l) => l.startsWith("1009,"))).toContain(",within_tolerance,");
    expect(lines.find((l) => l.startsWith("1009,"))).toContain(",82090,82050,-40,0.05,");
    expect(lines.find((l) => l.startsWith("1010,"))).toContain(",missing_flowless,");
  });

  it("takes the tolerance from a per-organization setting", async () => {
    const current = (await as(owner).config.list()).find((s) => s.key === "migration.parallel_run");
    expect(current).toBeTruthy();
    expect((await as(owner).migration.parallelRun.report({ period: "2024-01" })).tolerance).toMatchObject({ toleranceMinor: 100n, toleranceBp: 50, roundingMinor: 100n });
    await as(owner).config.set({ key: "migration.parallel_run", value: { toleranceMinor: "0", toleranceBp: 0, roundingMinor: "10" }, expectedVersion: current?.version ?? 0 });
    const strict = await as(owner).migration.parallelRun.report({ period: "2024-01" });
    // 0.40 is no longer within tolerance, and no longer small enough to call rounding: the tariff or its bands differ.
    expect(strict.rows.find((x) => x.legacyId === "A2")!.billing).toMatchObject({ status: "different", reason: "tariff_difference" });
    expect(strict.summary.billing.different).toBe(1);
    const latest = (await as(owner).config.list()).find((s) => s.key === "migration.parallel_run");
    await as(owner).config.set({ key: "migration.parallel_run", value: { toleranceMinor: "100", toleranceBp: 50, roundingMinor: "100" }, expectedVersion: latest!.version });
  });

  it("needs migration:read, is tenant-isolated and quiet without Billing", async () => {
    await expect(as(clerk).migration.parallelRun.report({ period: "2024-01" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(as(clerk).migration.parallelRun.csv({ period: "2024-01" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(as(clerk).migration.replay.verify()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await as(manager).migration.parallelRun.report({ period: "2024-01" })).rows).toHaveLength(3);
    const b = await as(ownerB).migration.parallelRun.report({ period: "2024-01" });
    expect(b).toMatchObject({ billingLicensed: false, rows: [] });
    expect(await as(ownerB).migration.parallelRun.periods()).toEqual([]);
    expect(await as(ownerB).migration.replay.verify()).toMatchObject({ billingLicensed: false, invoices: [] });
    await expect(as(owner).migration.parallelRun.report({ period: "2024-13" })).rejects.toThrow();
  });

  it("replays the migrated invoices through the engine and surfaces every difference, writing nothing", async () => {
    const before = [await snapshot(), await count("kernel.audit_log"), await count("kernel.outbox_event"), await count("kernel.exception")];
    const r = await as(owner).migration.replay.verify();
    expect([await snapshot(), await count("kernel.audit_log"), await count("kernel.outbox_event"), await count("kernel.exception")]).toEqual(before);
    expect(r.billingLicensed).toBe(true);
    expect(r.summary).toMatchObject({ invoices: 3, reproduced: 0, differs: 3, notReplayable: 0, differsWithUnconfirmedBands: 0 });
    const inv = new Map(r.invoices.map((i) => [i.legacyInvoiceId, i] as const));
    // INV1: 42 units of T1 (6 at 53.00, 14 at 119.00, 22 at 162.00) plus the cited sewer levy 120.50; the legacy file charged 1,180.00 for the water.
    const water = 6n * 5300n + 14n * 11_900n + 22n * 16_200n;
    expect(inv.get("INV1")).toMatchObject({ legacyTotal: 130_050n, recomputedTotal: water + 12_050n, difference: water + 12_050n - 130_050n, status: "differs" });
    expect(inv.get("INV1")!.lines.map((l) => [l.lineType, l.basis, l.recomputedAmount])).toEqual([["consumption", "recomputed", water], ["standing", "recomputed", 12_050n]]);
    // INV2: the standing charge cites no item, so it is carried at the legacy amount and the report says so.
    const inv2 = inv.get("INV2")!;
    expect(inv2.lines[1]).toMatchObject({ basis: "carried", recomputedAmount: null, note: expect.stringMatching(/carried at the legacy amount/) });
    expect(inv2.recomputedTotal).toBe(6n * 5300n + 14n * 11_900n + 10n * 16_200n + 12_050n);
    expect(r.summary.netDifference).toBe(r.invoices.reduce((s, i) => s + i.difference, 0n));
    expect((await as(owner).migration.replay.verify({ accountIds: [await mapped("A2")] })).summary.invoices).toBe(1);
  });

  it("reports an invoice the engine reproduces, and marks one that reaches the unconfirmed bands (OQ-1)", async () => {
    // A1, May 2024: 10 units of T1 (6 at 53.00, 4 at 119.00) and the cited sewer levy, exactly as the engine prices them.
    const header = "legacy_id,invoice_legacy_id,account_legacy_id,invoice_number,issue_date,due_date,period_from,period_to,status,invoice_type_code,invoice_total,invoice_total_minor,line_description,line_type,amount,amount_minor,quantity,tariff_legacy_id,charge_item_legacy_id";
    const csv = [header, "L90,INV9,A1,KW/2024/0009,2024-05-31,2024-06-14,2024-05-01,2024-05-31,paid,,914.50,,Water 10 m3,consumption,794.00,,10,T1,", "L91,INV9,A1,KW/2024/0009,2024-05-31,2024-06-14,2024-05-01,2024-05-31,paid,,914.50,,Sewer levy,standing,120.50,,,,CI2"].join("\n");
    await importBatch({ "invoice_history.csv": Buffer.from(csv) }, "One more invoice");
    const r = await as(owner).migration.replay.verify();
    expect(r.summary).toMatchObject({ invoices: 4, reproduced: 1, differs: 3 });
    expect(r.invoices.find((i) => i.legacyInvoiceId === "INV9")).toMatchObject({ status: "reproduced", difference: 0n, unconfirmedBands: false });
    expect((await as(owner).migration.replay.verify({ onlyDifferences: true })).invoices).toHaveLength(3);
  });

  it("refuses a second comparison row for the same account and period, and rolls a comparison batch back to free them", async () => {
    const clash = "legacy_id,account_legacy_id,period,legacy_billed\nPR9,A1,2024-01,1300.50\n";
    const batchId = randomUUID();
    await as(owner).migration.batches.create({ id: batchId, name: "Clash", tier: "B" });
    await upload(batchId, "parallel_run_legacy.csv", Buffer.from(clash));
    await stageBatch(A(), memory.storage, batchId);
    await as(owner).migration.batches.validate({ batchId });
    await runJobs(t.app, jobs);
    await as(owner).migration.batches.dryRun({ batchId });
    await as(owner).migration.batches.commit({ batchId, allowErrors: false });
    await runJobs(t.app, jobs);
    expect((await as(owner).migration.batches.get({ batchId })).status).toBe("failed");
    expect(await count("migration.legacy_comparison", sql`rolled_back_at is null`)).toBe(4);
    await as(owner).migration.batches.rollback({ batchId, reason: "Wrong file" });

    const [january] = await rows<{ batch_id: string }>(sql`select batch_id from migration.legacy_comparison where legacy_id = 'PR1' and organization_id = ${tenants.a.id}`);
    await as(owner).migration.batches.rollback({ batchId: january!.batch_id, reason: "Corrected file coming" });
    expect(await as(owner).migration.parallelRun.periods()).toEqual([]);
    // The rows stay on record, stamped; the report has nothing to compare, and the Flowless side still shows as missing in legacy.
    expect(await count("migration.legacy_comparison")).toBe(4);
    const empty = await as(owner).migration.parallelRun.report({ period: "2024-01" });
    expect(empty.rows.map((x) => x.billing.status)).toEqual(["missing_legacy", "missing_legacy"]);
    await expect(withTenant(t.app, tenants.a.id, (tx) => tx.execute(sql`update migration.legacy_comparison set legacy_billed = 1`))).rejects.toThrow();
    await expect(withTenant(t.app, tenants.a.id, (tx) => tx.execute(sql`delete from migration.legacy_comparison`))).rejects.toThrow();
  });
});
