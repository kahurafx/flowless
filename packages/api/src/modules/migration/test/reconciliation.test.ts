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
import { legacyLedgerSummary } from "../../billing";
import { stageBatch } from "../stage";
import type { PipelineContext } from "../store";

/*
 * Phase 8 M5: the per-account reconciliation gate (Q-06). The M4 sample set: A1 reconciles, A2 is 50.00 short with an
 * unknown-reason write-off, A3 and A5 reconcile, A4 owes nothing, A6 has no opening balance.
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

const FOUNDATION = ["hierarchy", "categories", "tariffs", "charge_items", "customers", "contacts", "accounts", "service_points", "meters", "last_readings"] as const;
const HISTORY = ["opening_balances", "reading_history", "invoice_history", "payment_history", "adjustment_history"] as const;
const sample = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/sample/${name}.csv`, import.meta.url)));
const files = (names: readonly string[]) => Object.fromEntries(names.map((e) => [`${e}.csv`, sample(e)]));

async function upload(batchId: string, fileName: string, bytes: Uint8Array) {
  const id = randomUUID();
  const caller = as(owner);
  const { upload: up } = await caller.files.announce({ id, subjectKind: "import_batch", subjectId: batchId, fileName, mimeType: "text/csv", sizeBytes: bytes.length });
  memory.putBytes(up!.url.replace("memory://", ""), bytes);
  expect((await caller.files.confirm({ id })).problem).toBeNull();
}

async function importBatch(fileSet: Record<string, Uint8Array>, name: string, tier: "A" | "B") {
  const batchId = randomUUID();
  await as(owner).migration.batches.create({ id: batchId, name, tier });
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
const report = async (scope: { batchId?: string; accountIds?: string[] } = {}) => new Map((await as(owner).migration.reconciliation.report(scope)).rows.map((r) => [r.accountNumber, r] as const));

let foundation: string;
let history: string;

describe("the reconciliation report (Q-06)", () => {
  it("imports the foundation and a tier B history batch", async () => {
    foundation = await importBatch(files(FOUNDATION), "Foundation", "A");
    history = await importBatch(files(HISTORY), "History", "B");
  });

  it("states computed closing, legacy closing, difference and status per account, from Billing's reads only", async () => {
    const r = await report();
    expect([...r.keys()]).toEqual(["1008", "1009", "1010", "1011", "1012", "1013"]);
    expect(r.get("1008")).toMatchObject({ status: "reconciled", computedClosing: MINOR(1196), legacyClosing: MINOR(1196), difference: 0n, legacyId: "A1" });
    expect(r.get("1009")).toMatchObject({ status: "variance", computedClosing: MINOR(1000.5), legacyClosing: MINOR(1050.5), difference: MINOR(50), customerName: expect.any(String) });
    expect(r.get("1010")).toMatchObject({ status: "reconciled", difference: 0n });
    expect(r.get("1011")).toMatchObject({ status: "reconciled" });
    expect(r.get("1012")).toMatchObject({ status: "reconciled" });
    // A6 never had an opening balance: missing data, not a silent zero.
    expect(r.get("1013")).toMatchObject({ status: "missing_data", legacyClosing: null, difference: null, problem: expect.stringMatching(/No opening balance/) });
    expect(r.get("1009")!.unknownReasonAdjustments).toBe(1);
    expect(r.get("1008")!.unknownReasonAdjustments).toBe(0);
  });

  it("scopes to a batch: the accounts it created, or those it gave opening balances", async () => {
    expect((await report({ batchId: foundation })).size).toBe(6);
    expect([...(await report({ batchId: history })).keys()]).toEqual(["1008", "1009", "1010", "1011", "1012"]);
    const one = await mapped("A2");
    expect([...(await report({ accountIds: [one] })).keys()]).toEqual(["1009"]);
  });

  it("is derived: running it again changes nothing and writes nothing", async () => {
    const before = [await count("billing.ledger_transaction"), await count("kernel.audit_log"), await count("kernel.exception"), await count("migration.account_signoff")];
    const first = await as(owner).migration.reconciliation.report({});
    const second = await as(owner).migration.reconciliation.report({});
    expect(second).toEqual(first);
    expect([await count("billing.ledger_transaction"), await count("kernel.audit_log"), await count("kernel.exception"), await count("migration.account_signoff")]).toEqual(before);
  });

  it("is tenant-isolated and needs the permission", async () => {
    expect((await as(ownerB).migration.reconciliation.report({})).rows).toEqual([]);
    expect((await as(ownerB).migration.reconciliation.report({})).billingLicensed).toBe(false);
    await expect(as(clerk).migration.reconciliation.report({})).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await as(manager).migration.reconciliation.report({})).rows).toHaveLength(6);
  });
});

describe("the gate and the legacy-variance line (Q-06)", () => {
  it("blocks go-live sign-off for an account with a difference or missing data, naming why", async () => {
    const a2 = await mapped("A2");
    const a6 = await mapped("A6");
    await expect(as(owner).migration.reconciliation.signOff({ accountIds: [a2] })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringMatching(/1009: differs from the legacy closing balance by 5000/),
    });
    await expect(as(owner).migration.reconciliation.signOff({ accountIds: [a6] })).rejects.toMatchObject({ message: expect.stringMatching(/1013: No opening balance/) });
    // One bad account stops the whole call: nothing is half signed off.
    await expect(as(owner).migration.reconciliation.signOff({ accountIds: [await mapped("A1"), a2] })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await count("migration.account_signoff")).toBe(0);
  });

  it("signs off reconciled accounts, once", async () => {
    const ids = [await mapped("A1"), await mapped("A3")];
    expect(await as(owner).migration.reconciliation.signOff({ accountIds: ids, batchId: history })).toEqual({ signedOff: 2, alreadySignedOff: 0 });
    expect(await as(owner).migration.reconciliation.signOff({ accountIds: ids })).toEqual({ signedOff: 0, alreadySignedOff: 2 });
    expect((await report()).get("1008")!.signedOff).toBe(true);
    await expect(as(clerk).migration.reconciliation.signOff({ accountIds: ids })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses an acceptance without permission, without a reason, for the wrong amount, or where nothing differs", async () => {
    const a2 = await mapped("A2");
    const base = { idempotencyKey: "accept-a2-first", accountId: a2, reason: "Legacy rounding, agreed with finance", expectedDifference: "5000" };
    await expect(as(manager).migration.reconciliation.accept(base)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(as(clerk).migration.reconciliation.accept(base)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(as(owner).migration.reconciliation.accept({ ...base, reason: " " })).rejects.toThrow();
    await expect(as(owner).migration.reconciliation.accept({ ...base, expectedDifference: "4000" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(as(owner).migration.reconciliation.accept({ ...base, accountId: await mapped("A1"), expectedDifference: "0" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringMatching(/already reconciles/) });
    await expect(as(owner).migration.reconciliation.accept({ ...base, accountId: await mapped("A6"), expectedDifference: "0" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringMatching(/no imported opening balance/) });
    await expect(as(owner).migration.reconciliation.accept({ ...base, accountId: randomUUID() })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await count("billing.legacy_variance")).toBe(0);
    expect(await count("billing.ledger_transaction", sql`entry_type = 'legacy_variance'`)).toBe(0);
  });

  it("accepts the difference as exactly one typed, dated, append-only ledger line, and the account then reconciles", async () => {
    const a2 = await mapped("A2");
    const notificationsBefore = await count("kernel.notification");
    const input = { idempotencyKey: "accept-a2-first", accountId: a2, reason: "Legacy rounding, agreed with finance", expectedDifference: "5000" };
    const result = await as(owner).migration.reconciliation.accept(input);
    expect(result.replayed).toBe(false);
    expect(result.variance).toMatchObject({ amount: MINOR(50), computedBefore: MINOR(1000.5), legacyClosing: MINOR(1050.5), cutoverDate: "2024-06-30", acceptedByUserId: owner.userId, reversed: false });

    const entries = await rows<{ type: string; src: string; eff: string; side: string; ledger: string; amount: string; doc: string | null }>(sql`
      select t.entry_type as type, t.source as src, t.effective_on::text as eff, e.side, e.ledger_account as ledger, e.amount::text as amount, t.document_id as doc
        from billing.ledger_transaction t join billing.ledger_entry e on e.transaction_id = t.id
       where t.organization_id = ${tenants.a.id} and t.entry_type = 'legacy_variance' order by e.line_no`);
    expect(entries).toEqual([
      { type: "legacy_variance", src: "migration", eff: "2024-06-30", side: "debit", ledger: "receivable", amount: "5000", doc: null },
      { type: "legacy_variance", src: "migration", eff: "2024-06-30", side: "credit", ledger: "opening_clearing", amount: "5000", doc: null },
    ]);
    expect((await as(owner).billing.balance({ accountId: a2 })).balance).toBe(MINOR(1050.5));

    // The summary Billing publishes now includes it, so the computed closing equals the legacy closing.
    const [s] = await withTenant(t.app, tenants.a.id, (tx) => legacyLedgerSummary(tx, { accountIds: [a2] }));
    expect(s).toMatchObject({ variances: MINOR(50), computedClosing: MINOR(1050.5), legacyClosing: MINOR(1050.5) });

    // The report says who accepted what and why.
    const row = (await report()).get("1009")!;
    expect(row).toMatchObject({ status: "variance_accepted", difference: 0n, variances: MINOR(50) });
    expect(row.acceptances).toMatchObject([{ acceptedByUserId: owner.userId, amount: MINOR(50), reason: "Legacy rounding, agreed with finance", reversed: false }]);
    const audit = await rows<{ action: string }>(sql`select action from kernel.audit_log where organization_id = ${tenants.a.id} and action = 'billing.legacy_variance_accepted'`);
    expect(audit).toHaveLength(1);

    // A repeat of the same request is a no-op.
    const again = await as(owner).migration.reconciliation.accept(input);
    expect(again.replayed).toBe(true);
    expect(again.variance.id).toBe(result.variance.id);
    expect(await count("billing.ledger_transaction", sql`entry_type = 'legacy_variance'`)).toBe(1);
    // Replay-only / quiet: no notification, no live event, no job.
    expect(await count("kernel.notification")).toBe(notificationsBefore);
    expect(await count("kernel.outbox_event", sql`not replay_only and type like 'billing.%'`)).toBe(0);
    expect(await count("kernel.job", sql`type like 'billing.%'`)).toBe(0);
    // Nobody else can post a second line for a difference that no longer exists.
    await expect(as(owner).migration.reconciliation.accept({ ...input, idempotencyKey: "accept-a2-second" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("never updates or deletes the posted line, and undoes it only by a reversal entry", async () => {
    const [v] = await rows<{ id: string; transaction_id: string }>(sql`select id, transaction_id from billing.legacy_variance where organization_id = ${tenants.a.id}`);
    await expect(withTenant(t.app, tenants.a.id, (tx) => tx.execute(sql`update billing.legacy_variance set reason = 'edited' where id = ${v!.id}`))).rejects.toThrow();
    await expect(withTenant(t.app, tenants.a.id, (tx) => tx.execute(sql`delete from billing.ledger_transaction where id = ${v!.transaction_id}`))).rejects.toThrow();

    await expect(as(manager).migration.reconciliation.reverse({ varianceId: v!.id, reason: "Entered in error" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const undone = await as(owner).migration.reconciliation.reverse({ varianceId: v!.id, reason: "Finance disagrees with the figure" });
    expect(undone).toMatchObject({ replayed: false, variance: { reversed: true } });
    expect(await count("billing.ledger_transaction", sql`entry_type = 'reversal' and source = 'migration' and reverses_transaction_id = ${v!.transaction_id}`)).toBe(1);
    expect((await as(owner).migration.reconciliation.reverse({ varianceId: v!.id, reason: "Again" })).replayed).toBe(true);
    expect(await count("billing.ledger_transaction", sql`entry_type = 'reversal' and reverses_transaction_id = ${v!.transaction_id}`)).toBe(1);

    // The difference is back and the account is not reconciled; the reversed acceptance stays on record.
    const row = (await report()).get("1009")!;
    expect(row).toMatchObject({ status: "variance", difference: MINOR(50) });
    expect(row.acceptances).toMatchObject([{ reversed: true }]);
    expect((await as(owner).billing.balance({ accountId: await mapped("A2") })).balance).toBe(MINOR(1000.5));
    await expect(as(owner).migration.reconciliation.signOff({ accountIds: [await mapped("A2")] })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // A fresh, deliberate acceptance closes it again.
    await as(owner).migration.reconciliation.accept({ idempotencyKey: "accept-a2-third", accountId: await mapped("A2"), reason: "Accepted after review of the legacy ledger", expectedDifference: "5000" });
    expect((await report()).get("1009")!.status).toBe("variance_accepted");
    expect(await as(owner).migration.reconciliation.signOff({ accountIds: [await mapped("A2")] })).toEqual({ signedOff: 1, alreadySignedOff: 0 });
  });
});

describe("the cutover readiness summary (Q-06, Q-07, Q-08)", () => {
  it("counts reconciled, accepted, unreconciled, held and unknown-reason, as a downloadable CSV", async () => {
    const out = await as(manager).migration.reconciliation.readiness({});
    expect(out.summary).toEqual({
      billingLicensed: true,
      accounts: 6,
      reconciled: 4,
      varianceAccepted: 1,
      unreconciled: 1,
      missingData: 1,
      noBaselineHeld: 0,
      unknownReasonAdjustments: 1,
      signedOff: 3,
      readyForGoLive: false,
    });
    expect(out.csv.startsWith("﻿account,legacy_id,customer,status")).toBe(true);
    const lines = out.csv.trim().split("\r\n");
    expect(lines).toHaveLength(7);
    const a2 = lines.find((l) => l.startsWith("1009,"))!;
    expect(a2).toContain("variance_accepted");
    expect(a2).toContain(`${owner.userId}`);
    expect(a2).toContain("Accepted after review of the legacy ledger");
    expect(lines.find((l) => l.startsWith("1013,"))).toContain("missing_data");
    await expect(as(clerk).migration.reconciliation.readiness({})).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await as(owner).migration.reconciliation.readiness({ batchId: history })).summary).toMatchObject({ accounts: 5, unreconciled: 0 });
  });

  it("the sample's meter M6 has no baseline, but account A3 is dormant, so it is not billed for consumption and not held; activating it holds it", async () => {
    expect((await as(owner).migration.baseline.scan()).held).toEqual([]);
    // Make A3 billable (a status change as the legacy system would have it), then scan: held with an owner, counted as not ready.
    await t.admin.execute(sql`alter table accounts.account disable trigger user`);
    await t.admin.execute(sql`update accounts.account set commercial_status = 'ACTIVE', service_status = 'CONNECTED' where id = ${await mapped("A3")}`);
    await t.admin.execute(sql`alter table accounts.account enable trigger user`);
    const scan = await as(owner).migration.baseline.scan();
    expect(scan.held.map((h) => h.accountId)).toEqual([await mapped("A3")]);
    expect(await count("kernel.exception", sql`type = 'NO_BASELINE' and status <> 'resolved' and owner_user_id = ${owner.userId}`)).toBe(1);
    const out = await as(owner).migration.reconciliation.readiness({});
    expect(out.summary).toMatchObject({ noBaselineHeld: 1, readyForGoLive: false });
    expect(out.csv.split("\r\n").find((l) => l.startsWith("1010,"))).toContain(",yes,");
  });

  it("is quiet when Billing is not licensed (the module matrix: an unlicensed module breaks nothing else)", async () => {
    const b = await as(ownerB).migration.reconciliation.readiness({});
    expect(b.summary).toMatchObject({ billingLicensed: false, accounts: 0, readyForGoLive: false });
    await expect(as(ownerB).migration.reconciliation.accept({ idempotencyKey: "accept-b-0001", accountId: randomUUID(), reason: "Not licensed here", expectedDifference: "1" })).rejects.toMatchObject({ code: "NOT_FOUND", message: expect.stringMatching(/Billing is not licensed/) });
    await expect(as(ownerB).migration.reconciliation.signOff({ accountIds: [randomUUID()] })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
