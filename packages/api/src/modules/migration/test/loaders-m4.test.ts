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
import { legacyAdjustments, legacyLedgerSummary, legacyWindowOf, postPayment, reversePayment } from "../../billing";
import { stageBatch } from "../stage";
import type { PipelineContext } from "../store";

/*
 * Phase 8 M4: opening balances (Billing) and the history entities (reading history, invoices, payments, adjustments)
 * run through the pipeline with the sample CSV set, on top of the M2 and M3 entities.
 */

let t: TestDatabase;
let owner: Member;
let ownerB: Member;
const memory = createMemoryStorage();
const as = (m: Member) => createCaller({ db: t.app, session: sessionOf(m), storage: memory.storage });
const A = (): PipelineContext => ({ organizationId: tenants.a.id, withTenant: (fn) => withTenant(t.app, tenants.a.id, fn) });

beforeAll(async () => {
  t = await startTestDatabase();
  await setEntitlements(t.app, tenants.a.id, ["migration", "accounts", "tariffs", "metering", "billing", "payments"]);
  await setEntitlements(t.app, tenants.b.id, ["migration", "accounts", "tariffs", "metering"]);
  owner = await addMember(t, tenants.a.id, "owner");
  ownerB = await addMember(t, tenants.b.id, "owner");
  // The invoice types a real organization gets from the Tariffs defaults.
  for (const [code, prefix] of [["usage", "INV-"], ["adjustment", "ADJ-"]] as const) {
    await as(owner).tariffs.invoiceTypes.create({ code, name: code, appliesTo: "account", numbering: { prefix, width: 6, start: 1 } });
  }
});
afterAll(() => t?.stop());

const FOUNDATION = ["hierarchy", "categories", "tariffs", "charge_items", "customers", "contacts", "accounts", "service_points", "meters", "last_readings"] as const;
const BALANCES = ["opening_balances"] as const;
const HISTORY = ["opening_balances", "reading_history", "invoice_history", "payment_history", "adjustment_history"] as const;
const sample = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/sample/${name}.csv`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);
const csv = (header: string[], body: string[][]) => text([header, ...body].map((r) => r.join(",")).join("\r\n") + "\r\n");
const files = (names: readonly string[]) => Object.fromEntries(names.map((e) => [`${e}.csv`, sample(e)]));

async function upload(m: Member, batchId: string, fileName: string, bytes: Uint8Array) {
  const id = randomUUID();
  const caller = as(m);
  const { upload: up } = await caller.files.announce({ id, subjectKind: "import_batch", subjectId: batchId, fileName, mimeType: "text/csv", sizeBytes: bytes.length });
  memory.putBytes(up!.url.replace("memory://", ""), bytes);
  expect((await caller.files.confirm({ id })).problem).toBeNull();
}

async function prepare(fileSet: Record<string, Uint8Array>, name: string, tier: "A" | "B" | "C" = "B") {
  const batchId = randomUUID();
  await as(owner).migration.batches.create({ id: batchId, name, tier });
  for (const [fileName, bytes] of Object.entries(fileSet)) await upload(owner, batchId, fileName, bytes);
  const summary = await stageBatch(A(), memory.storage, batchId);
  await as(owner).migration.batches.validate({ batchId });
  expect(await runJobs(t.app, jobs)).toMatchObject({ failed: 0 });
  const dry = await as(owner).migration.batches.dryRun({ batchId });
  return { batchId, dry, summary };
}

async function commit(batchId: string) {
  await as(owner).migration.batches.commit({ batchId, allowErrors: false });
  expect(await runJobs(t.app, jobs)).toMatchObject({ failed: 0 });
  const view = await as(owner).migration.batches.get({ batchId });
  if (view.status !== "committed") console.log(await messages(batchId));
  return view;
}

const rows = <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) => t.admin.execute<T>(q);
const count = async (table: string, where = sql`true`) => (await rows<{ n: number }>(sql`select count(*)::int as n from ${sql.raw(table)} where organization_id = ${tenants.a.id} and ${where}`))[0]!.n;
const messages = async (batchId: string) => (await as(owner).migration.errors.list({ batchId })).map((e) => `${e.column ?? ""}|${e.message}`);
const mapped = async (entity: string, legacy: string) => (await rows<{ id: string }>(sql`select flowless_id as id from migration.legacy_map where entity = ${entity} and legacy_id = ${legacy} and rolled_back_at is null and organization_id = ${tenants.a.id}`))[0]!.id;
const summaryOf = async () => {
  const list = await withTenant(t.app, tenants.a.id, (tx) => legacyLedgerSummary(tx));
  return new Map(await Promise.all(list.map(async (r) => [(await rows<{ number: string }>(sql`select number from accounts.account where id = ${r.accountId}`))[0]!.number, r] as const)));
};
const MINOR = (n: number) => BigInt(Math.round(n * 100));

describe("opening balances (Q-03, Q-04, Q-05, Q-07)", () => {
  it("is offered while Billing is licensed, and history entities are offered with it", async () => {
    const a = (await as(owner).migration.templates.list()).map((x) => x.entity);
    expect(a).toEqual([...FOUNDATION, "opening_balances", "reading_history", "invoice_history", "payment_history", "adjustment_history", "parallel_run_legacy"]);
    expect((await as(ownerB).migration.templates.list()).map((x) => x.entity)).not.toContain("opening_balances");
    const out = await as(owner).migration.templates.download({ entity: "opening_balances" });
    expect(out.csv).toContain("legacy_id,account_legacy_id,cutover_date,opening_date,opening_balance,opening_balance_minor,closing_balance,closing_balance_minor");
  });

  it("imports the foundation, then explains a tier that does not fit the files", async () => {
    const { batchId, dry } = await prepare(files(FOUNDATION), "Foundation", "A");
    expect(dry.totals.errors).toBe(0);
    expect((await commit(batchId)).status).toBe("committed");

    const batch = randomUUID();
    await as(owner).migration.batches.create({ id: batch, name: "Wrong tier", tier: "A" });
    await upload(owner, batch, "opening_balances.csv", sample("opening_balances"));
    await upload(owner, batch, "payment_history.csv", sample("payment_history"));
    await upload(owner, batch, "reading_history.csv", sample("reading_history"));
    const summary = await stageBatch(A(), memory.storage, batch);
    const text = summary.fileErrors.join(" ");
    expect(text).toMatch(/payment_history\.csv: This batch is tier A \(opening balances and the last reading only\), which does not include payment history\. History .* needs a tier B or C batch/);
    expect(text).toMatch(/reading_history\.csv: This batch is tier A/);
    expect(summary.fileErrors.join(" ")).not.toMatch(/opening_balances\.csv/);
  });

  it("posts a typed opening-balance entry with source migration and no invoice, bill, message or notification", async () => {
    const { batchId, dry } = await prepare(files(BALANCES), "Tier A balances", "A");
    expect(dry.entities.map((e) => [e.entity, e.total, e.wouldCreate, e.errors])).toEqual([["opening_balances", 5, 5, 0]]);
    expect((await commit(batchId)).status).toBe("committed");
    const entries = await rows<{ number: string; type: string; src: string; eff: string; side: string; ledger: string; amount: string; doc: string | null }>(sql`
      select a.number, t.entry_type as type, t.source as src, t.effective_on::text as eff, e.side, e.ledger_account as ledger, e.amount::text as amount, t.document_id as doc
        from billing.ledger_transaction t join billing.ledger_entry e on e.transaction_id = t.id join accounts.account a on a.id = e.account_id
       where t.organization_id = ${tenants.a.id} order by a.number, e.line_no`);
    expect(entries.map((e) => [e.number, e.type, e.src, e.eff, e.side, e.ledger, e.amount, e.doc])).toEqual([
      ["1008", "opening_balance", "migration", "2023-12-31", "debit", "receivable", "125050", null],
      ["1008", "opening_balance", "migration", "2023-12-31", "credit", "opening_clearing", "125050", null],
      ["1009", "opening_balance", "migration", "2023-12-31", "debit", "receivable", "80000", null],
      ["1009", "opening_balance", "migration", "2023-12-31", "credit", "opening_clearing", "80000", null],
      ["1010", "opening_balance", "migration", "2024-06-30", "credit", "receivable", "30000", null],
      ["1010", "opening_balance", "migration", "2024-06-30", "debit", "opening_clearing", "30000", null],
      ["1012", "opening_balance", "migration", "2023-12-31", "debit", "receivable", "64000", null],
      ["1012", "opening_balance", "migration", "2023-12-31", "credit", "opening_clearing", "64000", null],
    ]);
    // A zero balance is recorded (its cutover date and legacy closing) without a posting.
    expect(await count("billing.legacy_balance")).toBe(5);
    expect(await count("billing.legacy_balance", sql`amount = 0 and transaction_id is null`)).toBe(1);
    expect(await count("billing.document")).toBe(0);
    expect(await count("billing.cycle")).toBe(0);
    expect(await count("kernel.notification")).toBe(0);
    expect(await count("kernel.job", sql`type like 'billing.%'`)).toBe(0);
    expect(await count("kernel.outbox_event", sql`not replay_only and (type like 'billing.%' or type like 'payments.%')`)).toBe(0);
    const w = await withTenant(t.app, tenants.a.id, async (tx) => legacyWindowOf(tx, await mapped("accounts", "A1")));
    expect(w).toMatchObject({ openingDate: "2023-12-31", cutoverDate: "2024-06-30", amount: 125050n, legacyClosing: 119600n });
    // The balance reads back from the ledger with the sign convention positive = owes.
    const a3 = await as(owner).billing.balance({ accountId: await mapped("accounts", "A3") });
    expect(a3.balance).toBe(-30000n);
    expect(await as(owner).billing.balance({ accountId: await mapped("accounts", "A1") })).toMatchObject({ balance: 125050n });
    // Idempotent on the legacy id.
    const again = await prepare(files(BALANCES), "Again", "A");
    expect(again.dry.totals).toEqual({ wouldCreate: 0, wouldSkipAlreadyImported: 5, errors: 0 });
    const view = await commit(again.batchId);
    expect(view.counts.every((c) => c.skipped === c.total)).toBe(true);
    expect(await count("billing.ledger_transaction")).toBe(4);
    // Rollback by reversal: nothing is updated or deleted, the balance returns to zero.
    const first = (await as(owner).migration.batches.list()).find((b) => b.name === "Tier A balances")!;
    const result = await as(owner).migration.batches.rollback({ batchId: first.id, reason: "Wrong cutover" });
    expect(result.removed).toBe(5);
    expect(await count("billing.ledger_transaction")).toBe(8);
    expect(await count("billing.ledger_transaction", sql`entry_type = 'reversal' and source = 'migration'`)).toBe(4);
    expect(await as(owner).billing.balance({ accountId: await mapped("accounts", "A1") })).toMatchObject({ balance: 0n });
    expect(await withTenant(t.app, tenants.a.id, async (tx) => legacyWindowOf(tx, await mapped("accounts", "A1")))).toBeNull();
    expect((await summaryOf()).size).toBe(0);
    expect(await count("migration.legacy_map", sql`entity = 'opening_balances' and rolled_back_at is null`)).toBe(0);
    // The legacy ids are free again: the same file imports once more.
    const redo = await prepare(files(BALANCES), "Redo", "A");
    expect(redo.dry.totals).toMatchObject({ wouldCreate: 5, errors: 0 });
    expect((await commit(redo.batchId)).status).toBe("committed");
    expect((await as(owner).migration.batches.list()).find((b) => b.name === "Redo")!.status).toBe("committed");
    // Back to nothing for the tier B run below.
    await as(owner).migration.batches.rollback({ batchId: redo.batchId, reason: "Tier B follows" });
  });

  it("validates amounts exactly and the file's own contradictions", async () => {
    const head = ["legacy_id", "account_legacy_id", "cutover_date", "opening_date", "opening_balance", "opening_balance_minor", "closing_balance", "closing_balance_minor"];
    const { batchId, dry } = await prepare(
      {
        "opening_balances.csv": csv(head, [
          ["X1", "A1", "2024-06-30", "", "12.505", "", "", ""],
          ["X2", "A2", "2024-06-30", "", "10.00", "999", "", ""],
          ["X3", "A3", "2024-06-30", "", "", "", "", ""],
          ["X4", "NOPE", "2024-06-30", "", "1.00", "", "", ""],
          ["X5", "A4", "2024-06-30", "2024-07-01", "1.00", "", "", ""],
          ["X6", "A5", "2999-01-01", "", "1.00", "", "", ""],
          ["X7", "A5", "2024-06-30", "", "abc", "", "", ""],
          ["X8", "A6", "2024-06-30", "", "1.00", "", "", ""],
          ["X9", "A6", "2024-06-30", "", "2.00", "", "", ""],
        ]),
      },
      "Bad balances",
    );
    expect(dry.totals.errors).toBeGreaterThanOrEqual(9);
    const all = await messages(batchId);
    const has = (re: RegExp) => expect(all.some((m) => re.test(m)), `${re} in:\n${all.join("\n")}`).toBe(true);
    has(/^opening_balance\|opening_balance "12.505" is not an amount with at most 2 decimals/);
    has(/^opening_balance\|opening_balance \(10.00\) and opening_balance_minor \(999\) disagree/);
    has(/^opening_balance\|opening_balance is required/);
    has(/^account_legacy_id\|Account "NOPE" is not in this batch and was not imported before/);
    has(/^opening_date\|opening_date is after the cutover date/);
    has(/^cutover_date\|cutover_date is in the future/);
    has(/^opening_balance\|opening_balance "abc" is not an amount/);
    has(/^account_legacy_id\|Account A6 already has an opening balance on row/);
  });
});

describe("a whole tier B batch through the pipeline (Q-04, Q-05, Q-06 inputs, Q-07)", () => {
  let batch: string;

  it("dry run counts every entity and the groups are checked", async () => {
    const { batchId, dry } = await prepare(files(HISTORY), "Tier B", "B");
    batch = batchId;
    if (dry.totals.errors) console.log(await messages(batchId));
    expect(dry.entities.map((e) => [e.entity, e.total, e.wouldCreate, e.errors])).toEqual([
      ["opening_balances", 5, 5, 0],
      ["reading_history", 9, 9, 0],
      ["invoice_history", 6, 6, 0],
      ["payment_history", 3, 3, 0],
      ["adjustment_history", 5, 5, 0],
    ]);
  });

  it("commits balances, readings, invoices, payments and adjustments with original dates and no side effects", async () => {
    const view = await commit(batch);
    expect(view.status).toBe("committed");
    expect(view.counts.map((c) => [c.entity, c.committed])).toEqual([["opening_balances", 5], ["reading_history", 9], ["invoice_history", 6], ["payment_history", 3], ["adjustment_history", 5]]);

    // Invoices: one issued legacy invoice per group, original dates, lines flagged legacy, citations kept when given.
    const docs = await rows<{ number: string; account: string; kind: string; total: string; issued: string; due: string; src: string; lines: number; note: string }>(sql`
      select d.number, a.number as account, d.kind, d.total::text, d.issued_on::text as issued, d.due_on::text as due, d.source as src, d.line_count as lines, d.note
        from billing.document d join accounts.account a on a.id = d.account_id where d.organization_id = ${tenants.a.id} and d.kind = 'invoice' order by d.issued_on, a.number`);
    expect(docs.map((d) => [d.account, d.total, d.issued, d.due, d.src, d.lines])).toEqual([
      ["1008", "130050", "2024-01-31", "2024-02-14", "migration", 2],
      ["1009", "82050", "2024-01-31", "2024-02-14", "migration", 2],
      ["1008", "102050", "2024-02-29", "2024-03-14", "migration", 2],
    ]);
    expect(docs[0]!.note).toContain("KW/2024/0001");
    const lines = await rows<{ type: string; amount: string; legacy: boolean; tariff: string | null; item: string | null; qty: string | null }>(sql`
      select l.line_type as type, l.amount::text, l.legacy, l.tariff_version_id::text as tariff, l.charge_item_id::text as item, l.quantity::text as qty
        from billing.document_line l join billing.document d on d.id = l.document_id where d.organization_id = ${tenants.a.id} and d.issued_on = '2024-01-31' and d.account_id = ${await mapped("accounts", "A1")} order by l.position`);
    expect(lines.map((l) => [l.type, l.amount, l.legacy, l.tariff !== null, l.item !== null, l.qty])).toEqual([
      ["consumption", "118000", true, true, false, "42.000000"],
      ["standing", "12050", true, false, true, null],
    ]);
    expect(lines[0]!.tariff).toBe(await mapped("tariffs", "T1"));

    // Payments: raw event kept with its channel and code, posted on the original date, allocated, no receipt or notification.
    const pays = await rows<{ ref: string; channel: string; state: string; eff: string; src: string; amount: string }>(sql`
      select e.provider_reference as ref, e.channel, (select to_state from payments.payment_transition where payment_event_id = e.id order by step desc limit 1) as state,
             t.effective_on::text as eff, t.source as src, t.id::text is not null as x, e.amount::text as amount
        from payments.payment_event e join billing.ledger_transaction t on t.source_ref = e.id::text where e.organization_id = ${tenants.a.id} order by t.effective_on`);
    expect(pays.map((p) => [p.ref, p.channel, p.state, p.eff, p.src, p.amount])).toEqual([
      ["QWE123ABC", "mpesa_c2b", "allocated", "2024-02-10", "migration", "125050"],
      ["BNK-7781", "bank", "allocated", "2024-02-20", "migration", "50000"],
      ["RCPT-0042", "cash", "allocated", "2024-03-05", "migration", "100000"],
    ]);
    expect(await count("payments.payment_receipt")).toBe(0);
    expect(await count("kernel.notification")).toBe(0);
    expect(await count("billing.payment_allocation")).toBeGreaterThan(0);

    // Adjustments: typed, with the Q-07 reason marker.
    const adj = await withTenant(t.app, tenants.a.id, (tx) => legacyAdjustments(tx));
    expect(adj.map((a) => [a.legacyId, a.type, a.amount, a.effectiveOn, a.reason, a.reasonSource])).toEqual([
      ["AD1", "credit_note", -20000n, "2024-03-15", "Meter fault", "stated"],
      ["AD2", "write_off", -15000n, "2024-04-02", null, "unknown"],
      ["AD3", "debit_note", 7500n, "2024-04-10", "Late payment charge", "stated"],
      ["AD5", "other", 3000n, "2024-05-20", "REINSTATE FEE", "inferred"],
      ["AD4", "rebate", -4000n, "2024-05-12", "Burst main rebate", "stated"],
    ].sort((a, b) => String(a[3]).localeCompare(String(b[3]))) as never);
    expect((await withTenant(t.app, tenants.a.id, (tx) => legacyAdjustments(tx, { reasonUnknown: true }))).map((a) => a.legacyId)).toEqual(["AD2"]);
    const kinds = await rows<{ kind: string; entry: string }>(sql`select d.kind, t.entry_type as entry from billing.legacy_adjustment a join billing.ledger_transaction t on t.id = a.transaction_id left join billing.document d on d.id = a.document_id where a.organization_id = ${tenants.a.id} order by a.legacy_id`);
    expect(kinds).toEqual([{ kind: "credit_note", entry: "credit" }, { kind: null, entry: "write_off" }, { kind: "debit_note", entry: "adjustment" }, { kind: "credit_note", entry: "credit" }, { kind: "debit_note", entry: "adjustment" }]);

    // Readings: history is insert-only, source import, original dates; the voided stay voided; the last reading is the one baseline.
    const readings = await rows<{ value: string; read: string; status: string; purpose: string; note: string }>(sql`
      select r.value::text, to_char(r.read_at, 'YYYY-MM-DD') as read, s.status, r.purpose, r.note
        from metering.reading r join lateral (select status from metering.reading_status where reading_id = r.id order by seq desc limit 1) s on true
       where r.organization_id = ${tenants.a.id} and r.meter_id = ${await mapped("meters", "M1")} order by r.read_at, r.value`);
    expect(readings.map((r) => [r.value, r.read, r.status])).toEqual([
      ["17200", "2024-01-28", "valid"],
      ["17650", "2024-02-27", "valid"],
      ["18020", "2024-03-28", "valid"],
      ["18100", "2024-04-28", "voided"],
      ["18420", "2024-06-28", "valid"],
    ]);
    // RH5 duplicates the M3 last reading and RH8 the voided one: skipped, not written twice.
    expect(await count("metering.reading")).toBe(5 + 7);
    expect(await count("metering.reading", sql`source <> 'import'`)).toBe(0);
    const baseline = await rows<{ value: string }>(sql`
      select r.value::text from metering.reading r join lateral (select status, cleared from metering.reading_status where reading_id = r.id order by seq desc limit 1) s on true
       where r.meter_id = ${await mapped("meters", "M1")} and s.status = 'valid' and s.cleared order by r.read_at desc limit 1`);
    expect(baseline[0]!.value).toBe("18420");
    expect(await count("metering.reading", sql`purpose = 'final'`)).toBe(1);
    expect(await count("kernel.exception")).toBe(0);

    // No billing run, no messages, replay-only events.
    expect(await count("billing.cycle")).toBe(0);
    expect(await count("kernel.job", sql`type like 'billing.%'`)).toBe(0);
    expect(await count("kernel.outbox_event", sql`not replay_only and (type like 'billing.%' or type like 'payments.%' or type like 'metering.reading%')`)).toBe(0);
    expect(await count("kernel.outbox_event", sql`replay_only and type like 'payments.%'`)).toBeGreaterThan(0);
  });

  it("derives opening + invoices - payments + adjustments per account for the reconciliation gate", async () => {
    const s = await summaryOf();
    const a1 = s.get("1008")!;
    expect([a1.opening, a1.invoices, a1.payments, a1.adjustments, a1.computedClosing]).toEqual([MINOR(1250.5), MINOR(2321), MINOR(2250.5), MINOR(-125), MINOR(1196)]);
    expect(a1.legacyClosing).toBe(MINOR(1196));
    expect(a1.computedClosing).toBe(a1.legacyClosing);
    const a2 = s.get("1009")!;
    expect([a2.opening, a2.invoices, a2.payments, a2.adjustments, a2.computedClosing]).toEqual([MINOR(800), MINOR(820.5), MINOR(500), MINOR(-120), MINOR(1000.5)]);
    expect(a2.legacyClosing).toBe(MINOR(1050.5));
    expect(a2.legacyClosing! - a2.computedClosing).toBe(MINOR(50));
    const a5 = s.get("1012")!;
    expect(a5.computedClosing).toBe(a5.legacyClosing);
    expect(s.get("1010")!.computedClosing).toBe(MINOR(-300));
    expect(s.get("1011")!.computedClosing).toBe(0n);
    // And the ledger agrees with the derived figure: the balance at the cutover.
    expect((await as(owner).billing.balance({ accountId: await mapped("accounts", "A1") })).balance).toBe(a1.computedClosing);
    // The statement shows imported history at its original dates, in order, with a running total.
    const st = await as(owner).billing.statement({ accountId: await mapped("accounts", "A1") });
    expect(st.items.filter((i) => !i.pair?.settled).map((i) => [i.effectiveOn, i.lineType])).toEqual([
      ["2023-12-31", "adjustment"],
      ["2024-01-31", "invoice"],
      ["2024-02-10", "payment"],
      ["2024-02-29", "invoice"],
      ["2024-03-05", "payment"],
      ["2024-03-15", "credit_note"],
      ["2024-04-10", "debit_note"],
    ]);
    expect(st.closingBalance).toBe(a1.computedClosing);
  });

  it("is idempotent on legacy ids and transaction codes: the same files again create nothing", async () => {
    const before = [await count("billing.ledger_transaction"), await count("billing.document"), await count("payments.payment_event"), await count("metering.reading"), await count("billing.legacy_adjustment"), await count("billing.legacy_balance")];
    const { batchId, dry } = await prepare(files(HISTORY), "Tier B again", "B");
    expect(dry.totals).toEqual({ wouldCreate: 0, wouldSkipAlreadyImported: 28, errors: 0 });
    expect((await commit(batchId)).status).toBe("committed");
    expect([await count("billing.ledger_transaction"), await count("billing.document"), await count("payments.payment_event"), await count("metering.reading"), await count("billing.legacy_adjustment"), await count("billing.legacy_balance")]).toEqual(before);

    // A payment under a transaction code that exists (another legacy id) is adopted, not posted twice.
    const adopt = await prepare(
      { "payment_history.csv": csv(["legacy_id", "account_legacy_id", "channel", "reference", "paid_at", "amount"], [["PAYX", "A1", "mpesa", "QWE123ABC", "2024-02-10", "1250.50"]]) },
      "Adopt",
    );
    expect((await commit(adopt.batchId)).status).toBe("committed");
    expect(await count("payments.payment_event")).toBe(3);
    expect(await count("billing.ledger_transaction", sql`entry_type = 'payment'`)).toBe(3);
    // The same code with another amount is refused.
    const clash = await prepare({ "payment_history.csv": csv(["legacy_id", "account_legacy_id", "channel", "reference", "paid_at", "amount"], [["PAYY", "A1", "mpesa", "QWE123ABC", "2024-02-10", "1.00"]]) }, "Clash");
    await as(owner).migration.batches.commit({ batchId: clash.batchId, allowErrors: false });
    await runJobs(t.app, jobs);
    expect((await messages(clash.batchId)).join("\n")).toMatch(/Transaction code QWE123ABC already exists as a different payment/);
    await as(owner).migration.batches.rollback({ batchId: clash.batchId, reason: "Test" });
    await as(owner).migration.batches.rollback({ batchId: adopt.batchId, reason: "Test" });
    // The adopted payment was not this batch's: it is still allocated.
    expect(await count("payments.payment_transition", sql`to_state = 'reversed'`)).toBe(0);
  });

  it("treats imported invoices consistently: they can be voided, not re-billed", async () => {
    const inv = (await rows<{ id: string }>(sql`select id from billing.document where organization_id = ${tenants.a.id} and kind = 'invoice' and issued_on = '2024-01-31' and account_id = ${await mapped("accounts", "A2")}`))[0]!.id;
    void inv;
    await expect(
      as(owner).billing.documents.rebill({ documentId: inv, reason: "Wrong", idempotencyKey: "rebill-legacy-1", bill: { accountId: await mapped("accounts", "A2"), categoryId: randomUUID(), invoiceTypeId: randomUUID(), period: "2024-01", reading: { dial: 10 }, readings: [], flags: [] } as never }),
    ).rejects.toMatchObject({ message: expect.stringMatching(/imported from the legacy system .* cannot be re-billed/) });
  });

  it("refuses to roll back while later activity depends on it, naming each reason", async () => {
    const a1 = await mapped("accounts", "A1");
    const reversalsBefore = await count("billing.ledger_transaction", sql`entry_type = 'reversal'`);
    const eventId = randomUUID();
    await withTenant(t.app, tenants.a.id, (tx) => postPayment(tx, tenants.a.id, { accountId: a1, amount: 5000n, currency: "KES", paymentEventId: eventId, receivedOn: "2024-07-15", reference: "LIVE-1" }));
    await expect(as(owner).migration.batches.rollback({ batchId: batch, reason: "Too late" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringMatching(/(payments are allocated to|posting was made on the account after the import)/),
    });
    // Nothing was kept of the refused rollback.
    expect(await count("billing.ledger_transaction", sql`entry_type = 'reversal'`)).toBe(reversalsBefore);
    expect((await summaryOf()).get("1008")!.computedClosing).toBe(MINOR(1196));
    await withTenant(t.app, tenants.a.id, (tx) => reversePayment(tx, tenants.a.id, { paymentEventId: eventId, reason: "test" }));
  });

  it("rolls back by reversal only: posted money is never updated or deleted", async () => {
    // The live payment's reversal remains; the batch's own entries are reversed newest entity first.
    const before = await count("billing.ledger_transaction");
    const beforeDocs = await count("billing.document");
    const result = await as(owner).migration.batches.rollback({ batchId: batch, reason: "Re-run with the right cutover" });
    expect(result.removed).toBeGreaterThan(20);
    expect(await count("billing.ledger_transaction")).toBeGreaterThan(before);
    expect(await count("billing.document")).toBeGreaterThan(beforeDocs);
    expect(await count("billing.document", sql`kind = 'reversal'`)).toBe(3 + 4);
    expect((await summaryOf()).size).toBe(0);
    expect(await count("billing.legacy_adjustment")).toBe(5);
    expect(await withTenant(t.app, tenants.a.id, (tx) => legacyAdjustments(tx))).toEqual([]);
    for (const code of ["A1", "A2", "A3", "A4", "A5"]) {
      expect((await as(owner).billing.balance({ accountId: await mapped("accounts", code) })).balance, code).toBe(0n);
    }
    // History readings are voided; the last readings (another batch) are untouched.
    const valid = await rows<{ n: number }>(sql`
      select count(*)::int as n from metering.reading r join lateral (select status from metering.reading_status where reading_id = r.id order by seq desc limit 1) s on true
       where r.organization_id = ${tenants.a.id} and s.status = 'valid'`);
    expect(valid[0]!.n).toBe(4);
    expect(await count("payments.payment_event")).toBe(3);
    expect(await count("payments.payment_transition", sql`to_state = 'reversed'`)).toBe(3);
    // The legacy ids are free: it imports again.
    const redo = await prepare(files(HISTORY), "Tier B after rollback", "B");
    expect(redo.dry.totals).toMatchObject({ wouldCreate: 28, errors: 0 });
    expect((await commit(redo.batchId)).status).toBe("committed");
    expect((await summaryOf()).get("1009")!.computedClosing).toBe(MINOR(1000.5));
  });
});

describe("validation and commit checks of the history entities (Q-04, Q-06, Q-07)", () => {
  it("checks invoice groups: sums, repeated headers, cancelled status, unknown words, three-decimal money", async () => {
    const head = ["legacy_id", "invoice_legacy_id", "account_legacy_id", "issue_date", "status", "invoice_total", "line_description", "line_type", "amount", "amount_minor", "quantity"];
    const { batchId } = await prepare(
      {
        "invoice_history.csv": csv(head, [
          ["B1", "I1", "A1", "2024-02-01", "issued", "100.00", "Water", "consumption", "60.00", "", ""],
          ["B2", "I1", "A1", "2024-02-01", "issued", "100.00", "Standing", "standing", "30.00", "", ""],
          ["B3", "I2", "A1", "2024-02-01", "issued", "", "Water", "consumption", "10.00", "", ""],
          ["B4", "I2", "A2", "2024-02-01", "issued", "", "Standing", "standing", "10.00", "", ""],
          ["B5", "I3", "A1", "2024-02-01", "cancelled", "", "Water", "consumption", "10.00", "", ""],
          ["B6", "I4", "A1", "2024-02-01", "issued", "", "Water", "gold plating", "10.00", "", ""],
          ["B7", "I5", "A1", "2024-02-01", "issued", "", "Water", "", "10.005", "", ""],
          ["B8", "I6", "A1", "2024-02-01", "issued", "", "Discount", "charge", "-50.00", "", ""],
          ["B9", "I7", "A1", "2024-02-01", "issued", "", "Water", "", "10.00", "1000", "x"],
          ["B10", "I8", "A1", "2024-02-01", "issued", "", "Water", "", "10.00", "", ""],
          ["B11", "I8", "A1", "2024-02-01", "issued", "", "Standing", "", "5.00", "", ""],
        ]),
      },
      "Bad invoices",
    );
    const all = await messages(batchId);
    const has = (re: RegExp) => expect(all.some((m) => re.test(m)), `${re} in:\n${all.join("\n")}`).toBe(true);
    has(/^invoice_total\|invoice_total 10000 \(minor units\) is not the sum of the lines of invoice I1: 9000/);
    has(/^account_legacy_id\|account_legacy_id differs from line B3 of invoice I2/);
    has(/^status\|status "cancelled": a cancelled invoice has no effect on the balance; leave it out/);
    has(/^line_type\|line_type "gold plating" is not known; use /);
    has(/^amount\|amount "10.005" is not an amount with at most 2 decimals/);
    has(/^amount\|Invoice I6 adds up to less than zero/);
    has(/^amount\|amount \(10.00\) and amount_minor \(1000\) disagree|^quantity\|quantity "x"/);
    // A good line of an invoice with a bad sibling is not imported either.
    has(/has a problem, so none of its rows can be imported|Another row of I1 has a problem/);
    // I8 is fine: it is the only group without a message.
    expect(all.some((m) => /I8/.test(m))).toBe(false);
  });

  it("explains an adjustment's sign, type and an unknown reason, and history outside the account's window", async () => {
    const { batchId, dry } = await prepare(
      {
        "adjustment_history.csv": csv(["legacy_id", "account_legacy_id", "adjustment_date", "type", "amount", "reason"], [
          ["Z1", "A1", "2024-03-01", "credit_note", "50.00", "x"],
          ["Z2", "A1", "2024-03-01", "debit_note", "-50.00", "x"],
          ["Z3", "A1", "2024-03-01", "gift", "5.00", "x"],
          ["Z4", "A1", "2024-03-01", "other", "0", "x"],
          ["Z5", "A1", "2024-03-01", "write_off", "-1.00", ""],
        ]),
      },
      "Bad adjustments",
    );
    expect(dry.totals.errors).toBe(4);
    const all = (await messages(batchId)).join("\n");
    expect(all).toMatch(/A credit note reduces what the customer owes: give a negative amount/);
    expect(all).toMatch(/A debit note adds to what the customer owes: give a positive amount/);
    expect(all).toMatch(/type "gift" is not known; use /);
    expect(all).toMatch(/amount cannot be zero/);

    // Dated on or before the opening balance date, after the cutover, or for an account without an opening balance: refused at commit with the fix.
    const late = await prepare(
      {
        "adjustment_history.csv": csv(["legacy_id", "account_legacy_id", "adjustment_date", "type", "amount", "reason"], [
          ["W1", "A1", "2023-12-31", "debit_note", "5.00", "before"],
          ["W2", "A1", "2024-07-01", "debit_note", "5.00", "after"],
          ["W3", "A6", "2024-03-01", "debit_note", "5.00", "no balance"],
          ["W4", "A3", "2024-03-01", "debit_note", "5.00", "as at cutover"],
        ]),
      },
      "Windows",
    );
    await as(owner).migration.batches.commit({ batchId: late.batchId, allowErrors: false });
    await runJobs(t.app, jobs);
    const msg = (await messages(late.batchId)).join("\n");
    expect(msg).toMatch(/on or before the opening balance date 2023-12-31 of account A1/);
    expect(msg).toMatch(/after the cutover date 2024-06-30 of account A1/);
    expect(msg).toMatch(/Account A6 has no opening balance, and history needs one/);
    expect(msg).toMatch(/Give opening_date as the day before the history starts/);
    expect(await count("billing.legacy_adjustment", sql`legacy_id like 'W%'`)).toBe(0);
  });

  it("keeps history readings from becoming a second baseline", async () => {
    const { batchId } = await prepare(
      {
        "reading_history.csv": csv(["legacy_id", "meter_legacy_id", "value", "read_at", "quality", "voided", "purpose"], [
          ["Q1", "M1", "18500", "2024-07-01", "", "", ""],
          ["Q2", "M1", "18420", "2024-06-28", "", "", ""],
          ["Q3", "M1", "18000", "2024-06-28", "", "", ""],
          ["Q4", "M5", "100", "2024-01-01", "", "", ""],
          ["Q5", "M1", "100000", "2024-01-01", "", "", ""],
        ]),
      },
      "History readings",
    );
    const all = (await messages(batchId)).join("\n");
    expect(all).toMatch(/A 5-digit dial cannot show 100000/);
    await as(owner).migration.batches.commit({ batchId, allowErrors: true });
    await runJobs(t.app, jobs);
    const msg = (await messages(batchId)).join("\n");
    expect(msg).toMatch(/A reading dated 2024-07-01 is not older than the meter's last reading \(18420 on 2024-06-28\)/);
    expect(msg).toMatch(/A reading dated 2024-06-28 is not older/);
  });
});
