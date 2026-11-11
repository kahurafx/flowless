import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { withTenant } from "@flowless/db";
import { TRPCError } from "@trpc/server";
import ExcelJS from "exceljs";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { defineImportLoader, loaderFor, registerImportLoader, unregisterImportLoader, type CommitRow, type EntityLoader } from "../../../kernel/import-loader-registry";
import { runJobs } from "../../../kernel/jobs";
import { createMemoryStorage } from "../../../kernel/storage";
import { createCaller } from "../../../root";
import { addMember, sessionOf, type Member } from "../../../test-support";
import { jobs } from "../../../wiring";
import { commitBatch } from "../commit";
import { stageBatch } from "../stage";
import type { PipelineContext } from "../store";

async function expectCode(promise: Promise<unknown>, code: TRPCError["code"], message?: RegExp) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof TRPCError, `expected a TRPCError but got: ${String(err)}`);
    assert.equal(err.code, code, `${err.code}: ${err.message}`);
    if (message) assert.match(err.message, message);
    return;
  }
  assert.fail(`expected ${code} but the call succeeded`);
}

/** Test loaders write to a plain table, standing in for the owning modules' tables (M2 to M5 bring the real ones). */
const flags = { rowError: new Set<string>(), throwOn: null as string | null, throwAlways: false };

const insert = (tx: import("@flowless/db").Transaction, org: string, source: string, kind: string, name: string, ref: string | null, amount: bigint | null = null) =>
  tx.execute<{ id: string }>(sql`insert into public.mig_target (organization_id, kind, name, ref, amount, source) values (${org}, ${kind}, ${name}, ${ref}, ${amount}, ${source}) returning id`).then((r) => r[0]!.id);

const categories = defineImportLoader({
  entity: "categories",
  module: "kernel",
  columns: [{ key: "name", label: "Name", required: true }],
  validate: (row) => (row.name!.includes("!") ? { ok: false, errors: [{ column: "name", message: "Name cannot contain !" }] } : { ok: true, mapped: { name: row.name } }),
  async commit(tx, rows, ctx) {
    const out = [];
    for (const r of rows) out.push({ legacyId: r.legacyId, flowlessId: await insert(tx, ctx.organizationId, ctx.source, "category", String(r.mapped.name), null) });
    return out;
  },
  async rollback(tx, items) {
    const blocked = [];
    for (const i of items) {
      const [dep] = await tx.execute(sql`select 1 from public.mig_target where kind = 'customer' and ref = ${i.flowlessId}`);
      if (dep) blocked.push({ legacyId: i.legacyId, reason: "customers use it" });
    }
    if (!blocked.length) for (const i of items) await tx.execute(sql`delete from public.mig_target where id = ${i.flowlessId}`);
    return { blocked };
  },
}) satisfies EntityLoader;

const customers = defineImportLoader({
  entity: "customers",
  module: "kernel",
  columns: [{ key: "name", label: "Name", required: true }, { key: "category_legacy_id", label: "Category legacy id", required: false }],
  async validate(row, ctx) {
    const cat = row.category_legacy_id;
    if (cat && !(await ctx.exists("categories", cat))) return { ok: false, errors: [{ column: "category_legacy_id", message: `Unknown category ${cat}` }] };
    return { ok: true, mapped: { name: row.name, category: cat ?? null } };
  },
  async commit(tx, rows: readonly CommitRow[], ctx) {
    const out = [];
    for (const r of rows) {
      if (flags.throwAlways || flags.throwOn === r.legacyId) throw new Error(`loader broke on ${r.legacyId}`);
      if (flags.rowError.has(r.legacyId)) {
        out.push({ legacyId: r.legacyId, error: "The target refused this customer" });
        continue;
      }
      const category = r.mapped.category ? await ctx.resolve("categories", String(r.mapped.category)) : null;
      out.push({ legacyId: r.legacyId, flowlessId: await insert(tx, ctx.organizationId, ctx.source, "customer", String(r.mapped.name), category) });
    }
    return out;
  },
  async rollback(tx, items) {
    const blocked = [];
    for (const i of items) {
      const [dep] = await tx.execute(sql`select 1 from public.mig_target where kind = 'account' and ref = ${i.flowlessId}`);
      if (dep) blocked.push({ legacyId: i.legacyId, reason: "an account uses it" });
    }
    if (!blocked.length) for (const i of items) await tx.execute(sql`delete from public.mig_target where id = ${i.flowlessId}`);
    return { blocked };
  },
});

const accounts = defineImportLoader({
  entity: "accounts",
  module: "accounts",
  columns: [{ key: "customer_legacy_id", label: "Customer legacy id", required: true }, { key: "balance", label: "Balance", required: true }],
  async validate(row, ctx) {
    const errors = [];
    if (!/^\d+$/.test(row.balance!)) errors.push({ column: "balance", message: "Balance must be whole minor units" });
    if (!(await ctx.exists("customers", row.customer_legacy_id!))) errors.push({ column: "customer_legacy_id", message: `Unknown customer ${row.customer_legacy_id}` });
    return errors.length ? { ok: false, errors } : { ok: true, mapped: { customer: row.customer_legacy_id, balance: row.balance } };
  },
  async commit(tx, rows, ctx) {
    const out = [];
    for (const r of rows) out.push({ legacyId: r.legacyId, flowlessId: await insert(tx, ctx.organizationId, ctx.source, "account", `acct ${r.legacyId}`, await ctx.resolve("customers", String(r.mapped.customer)), BigInt(String(r.mapped.balance))) });
    return out;
  },
  async rollback(tx, items) {
    for (const i of items) await tx.execute(sql`delete from public.mig_target where id = ${i.flowlessId}`);
    return { blocked: [] };
  },
});

const realLoaders: EntityLoader[] = [];
let t: TestDatabase;
let owner: Member;
let manager: Member;
let clerk: Member;
let ownerB: Member;
const memory = createMemoryStorage();
const as = (m: Member) => createCaller({ db: t.app, session: sessionOf(m), storage: memory.storage });
const ctxFor = (organizationId: string): PipelineContext => ({ organizationId, withTenant: (fn) => withTenant(t.app, organizationId, fn) });
const A = () => ctxFor(tenants.a.id);

beforeAll(async () => {
  t = await startTestDatabase();
  await t.admin.execute(sql`create table public.mig_target (id uuid primary key default gen_random_uuid(), organization_id uuid not null, kind text not null, name text, ref text, amount bigint, source text)`);
  await t.admin.execute(sql`grant all on public.mig_target to flowless_app`);
  await setEntitlements(t.app, tenants.a.id, ["migration", "accounts"]);
  await setEntitlements(t.app, tenants.b.id, ["migration"]);
  owner = await addMember(t, tenants.a.id, "owner");
  manager = await addMember(t, tenants.a.id, "manager");
  clerk = await addMember(t, tenants.a.id, "clerk");
  ownerB = await addMember(t, tenants.b.id, "owner");
  // The owning modules' real loaders are wired; these tests swap in stand-ins over a scratch table and restore them after.
  for (const l of [categories, customers, accounts]) {
    const real = loaderFor(l.entity);
    if (real) {
      realLoaders.push(real);
      unregisterImportLoader(l.entity);
    }
    registerImportLoader(l);
  }
});
afterAll(async () => {
  for (const e of ["categories", "customers", "accounts"] as const) unregisterImportLoader(e);
  for (const real of realLoaders) registerImportLoader(real);
  await t?.stop();
});

const csv = (header: string[], rows: string[][]) => [header, ...rows].map((r) => r.join(",")).join("\r\n") + "\r\n";

async function upload(m: Member, batchId: string, fileName: string, bytes: Uint8Array, mimeType: "text/csv" | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" | "application/zip" = "text/csv") {
  const id = randomUUID();
  const caller = as(m);
  const { upload: up } = await caller.files.announce({ id, subjectKind: "import_batch", subjectId: batchId, fileName, mimeType, sizeBytes: bytes.length });
  memory.putBytes(up!.url.replace("memory://", ""), bytes);
  expect((await caller.files.confirm({ id })).problem).toBeNull();
  return id;
}
const text = (s: string) => new TextEncoder().encode(s);

async function xlsx(sheets: Record<string, string[][]>) {
  const book = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(sheets)) book.addWorksheet(name).addRows(rows);
  return new Uint8Array(await book.xlsx.writeBuffer());
}

async function newBatch(m: Member, name = "Legacy", tier: "A" | "B" | "C" = "A") {
  const id = randomUUID();
  await as(m).migration.batches.create({ id, name, tier });
  return id;
}

/** Validate through the procedure and the worker's job runner. */
async function validate(m: Member, batchId: string) {
  await as(m).migration.batches.validate({ batchId });
  expect(await runJobs(t.app, jobs)).toMatchObject({ failed: 0 });
}

/** Commit through the procedure and the job runner, returning the batch afterwards. */
async function commit(m: Member, batchId: string, allowErrors = false) {
  await as(m).migration.batches.commit({ batchId, allowErrors });
  expect(await runJobs(t.app, jobs)).toMatchObject({ failed: 0 });
  return as(m).migration.batches.get({ batchId });
}

const targets = async (kind?: string) =>
  (await t.admin.execute<{ n: number }>(sql`select count(*)::int as n from public.mig_target where organization_id = ${tenants.a.id} ${kind ? sql`and kind = ${kind}` : sql``}`))[0]!.n;
const mapCount = async () => (await t.admin.execute<{ n: number }>(sql`select count(*)::int as n from migration.legacy_map where organization_id = ${tenants.a.id} and rolled_back_at is null`))[0]!.n;

const CATEGORIES = csv(["legacy_id", "name"], [["K1", "Domestic"], ["K2", "Commercial"], ["K3", "Bad!"]]);
const CUSTOMERS = csv(["Legacy ID", "Customer Name", "Category"], [["C1", "Wanjiru", "K1"], ["C2", "Baraka", "K2"], ["C3", "Achieng", ""], ["C1", "Duplicate", ""], ["C5", "Otieno", "NOPE"]]);
const entityRow = (view: Awaited<ReturnType<ReturnType<typeof as>["migration"]["batches"]["get"]>>, entity: string) => view.counts.find((c) => c.entity === entity)!;

describe("the import pipeline (Q-01 to Q-03, Q-07)", () => {
  let first: string;

  it("stages CSV and Excel files with a mapping per entity, validates with errors, shows a dry run and an error report", async () => {
    first = await newBatch(owner, "Kahawa legacy");
    await upload(owner, first, "categories.csv", text(CATEGORIES));
    await upload(owner, first, "customers_001.csv", text(CUSTOMERS));
    await upload(owner, first, "legacy.xlsx", await xlsx({ Accounts: [["legacy_id", "customer_legacy_id", "balance"], ["A1", "C1", "1500"], ["A2", "C2", "abc"], ["A3", "CX", "10"]] }), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    // Staging is a worker job: the procedure queues it.
    await as(owner).migration.batches.stage({ batchId: first });
    const queued = await t.admin.execute<{ type: string }>(sql`select type from kernel.job where organization_id = ${tenants.a.id} and type = 'migration.stage'`);
    expect(queued).toHaveLength(1);
    const summary = await stageBatch(A(), memory.storage, first);
    expect(summary).toMatchObject({ skipped: false, tables: 3, rows: 11, fileErrors: [] });
    // Staging again changes nothing.
    expect(await stageBatch(A(), memory.storage, first)).toMatchObject({ skipped: true });

    let view = await as(owner).migration.batches.get({ batchId: first });
    expect(view.status).toBe("staged");
    expect(view.counts.map((c) => [c.entity, c.total])).toEqual([["categories", 3], ["customers", 5], ["accounts", 3]]);
    // Auto-mapping guessed what it could: "Customer Name" is not "Name".
    expect(view.mappings.customers).toEqual({ legacy_id: "Legacy ID" });

    // First pass: customers have an unmapped required column, so they and what depends on them are invalid.
    await validate(owner, first);
    view = await as(owner).migration.batches.get({ batchId: first });
    expect(view.status).toBe("validated");
    expect(entityRow(view, "customers")).toMatchObject({ wouldCreate: 0, errors: 5 });
    expect((await as(owner).migration.errors.list({ batchId: first })).map((e) => e.message)).toContain("Required column is not mapped: Name");

    // Fix the mapping: everything is read again.
    expect(await as(owner).migration.batches.setMapping({ batchId: first, entity: "customers", mapping: { legacy_id: "Legacy ID", name: "Customer Name", category_legacy_id: "Category" } })).toMatchObject({ changed: true, status: "staged" });
    await expectCode(as(owner).migration.batches.setMapping({ batchId: first, entity: "customers", mapping: { name: "No such column" } }), "BAD_REQUEST");
    await expectCode(as(owner).migration.batches.setMapping({ batchId: first, entity: "meters", mapping: {} }), "NOT_FOUND");
    expect(await as(owner).migration.batches.setMapping({ batchId: first, entity: "customers", mapping: { legacy_id: "Legacy ID", name: "Customer Name", category_legacy_id: "Category" } })).toMatchObject({ changed: false });
    await validate(owner, first);

    // Dry run (Q-02): per entity, would create / already imported / errors.
    const dry = await as(owner).migration.batches.dryRun({ batchId: first });
    expect(dry.status).toBe("dry_run_ready");
    expect(dry.entities.map((e) => [e.entity, e.total, e.wouldCreate, e.wouldSkipAlreadyImported, e.errors])).toEqual([
      ["categories", 3, 2, 0, 1],
      ["customers", 5, 3, 0, 2],
      ["accounts", 3, 1, 0, 2],
    ]);
    expect(dry.totals).toEqual({ wouldCreate: 6, wouldSkipAlreadyImported: 0, errors: 5 });
    expect(await targets()).toBe(0);

    // The error report is a downloadable CSV naming the row and column.
    const report = await as(owner).migration.errors.report({ batchId: first });
    expect(report.count).toBe(5);
    expect(report.csv.startsWith("\uFEFFentity,row,legacy_id,column,problem,stage")).toBe(true);
    expect(report.csv).toContain("categories,4,K3,name,Name cannot contain !,validate");
    expect(report.csv).toContain("customers,5,C1,legacy_id,Legacy ID C1 is already on row 2 of this file,validate");
    expect(report.csv).toContain("accounts,3,A2,balance,Balance must be whole minor units,validate");
  });

  it("refuses to commit errors unless told to leave them out, then commits in dependency order with source = migration", async () => {
    await expectCode(as(owner).migration.batches.commit({ batchId: first }), "PRECONDITION_FAILED", /5 problems found/);
    const view = await commit(owner, first, true);
    expect(view.status).toBe("committed");
    expect(view.committedAt).not.toBeNull();
    expect([await targets("category"), await targets("customer"), await targets("account")]).toEqual([2, 3, 1]);
    expect(await mapCount()).toBe(6);
    expect(entityRow(view, "customers")).toMatchObject({ committed: 3, errors: 2 });
    const rows = await t.admin.execute<{ source: string; ref: string | null; amount: string | null }>(sql`select source, ref, amount::text from public.mig_target where organization_id = ${tenants.a.id}`);
    expect(new Set(rows.map((r) => r.source))).toEqual(new Set(["migration"]));
    // A customer got the category made earlier in the same batch; the account got its customer and its amount.
    const wanjiru = (await t.admin.execute<{ ref: string }>(sql`select ref from public.mig_target where name = 'Wanjiru'`))[0]!;
    const category = (await t.admin.execute<{ id: string }>(sql`select id from public.mig_target where name = 'Domestic'`))[0]!;
    expect(wanjiru.ref).toBe(category.id);
    expect(rows.find((r) => r.amount)?.amount).toBe("1500");
    // Committed means done: a second commit is refused.
    await expectCode(as(owner).migration.batches.commit({ batchId: first }), "PRECONDITION_FAILED");
  });

  it("is idempotent on legacy_id: importing the same files again creates nothing and the dry run says already imported", async () => {
    const again = await newBatch(owner, "Same files again");
    await upload(owner, again, "categories.csv", text(CATEGORIES));
    await upload(owner, again, "customers.csv", text(CUSTOMERS));
    await upload(owner, again, "accounts.xlsx", await xlsx({ Sheet1: [["legacy_id", "customer_legacy_id", "balance"], ["A1", "C1", "1500"], ["A2", "C2", "abc"], ["A3", "CX", "10"]] }), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    await stageBatch(A(), memory.storage, again);
    await as(owner).migration.batches.setMapping({ batchId: again, entity: "customers", mapping: { legacy_id: "Legacy ID", name: "Customer Name", category_legacy_id: "Category" } });
    await validate(owner, again);
    const dry = await as(owner).migration.batches.dryRun({ batchId: again });
    expect(dry.totals).toEqual({ wouldCreate: 0, wouldSkipAlreadyImported: 6, errors: 5 });
    const view = await commit(owner, again, true);
    expect(view.status).toBe("committed");
    expect(entityRow(view, "categories")).toMatchObject({ skipped: 2, committed: 0 });
    expect([await targets("category"), await targets("customer"), await targets("account"), await mapCount()]).toEqual([2, 3, 1, 6]);
  });

  it("rolls back only what the batch created, so the repeat batch's rollback touches nothing and the first one's removes its rows", async () => {
    const dup = (await as(owner).migration.batches.list()).find((b) => b.name === "Same files again")!;
    expect(await as(owner).migration.batches.rollback({ batchId: dup.id, reason: "Test" })).toMatchObject({ removed: 0 });
    expect(await targets()).toBe(6);
    const result = await as(owner).migration.batches.rollback({ batchId: first, reason: "Wrong cut-off date" });
    expect(result.removed).toBe(6);
    expect(await targets()).toBe(0);
    expect(await mapCount()).toBe(0);
    const view = await as(owner).migration.batches.get({ batchId: first });
    expect(view.status).toBe("rolled_back");
    expect(entityRow(view, "customers")).toMatchObject({ rolledBack: 3 });
    await expectCode(as(owner).migration.batches.rollback({ batchId: first, reason: "again" }), "PRECONDITION_FAILED");
    // The legacy ids are free again: the same file imports afresh.
    const third = await newBatch(owner, "After rollback");
    await upload(owner, third, "categories.csv", text(CATEGORIES));
    await stageBatch(A(), memory.storage, third);
    await validate(owner, third);
    const dry = await as(owner).migration.batches.dryRun({ batchId: third });
    expect(dry.totals).toEqual({ wouldCreate: 2, wouldSkipAlreadyImported: 0, errors: 1 });
  });
});

describe("chunked, resumable commit (Q-02, NF-24)", () => {
  const customerCsv = (prefix: string, n: number) => csv(["legacy_id", "name"], Array.from({ length: n }, (_, i) => [`${prefix}${i + 1}`, `Customer ${prefix}${i + 1}`]));

  async function stagedBatch(prefix: string, n: number) {
    const id = await newBatch(owner, `Run ${prefix}`);
    await upload(owner, id, "customers.csv", text(customerCsv(prefix, n)));
    await stageBatch(A(), memory.storage, id);
    await validate(owner, id);
    await as(owner).migration.batches.dryRun({ batchId: id });
    return id;
  }
  const committing = async (id: string) => {
    await as(owner).migration.batches.commit({ batchId: id });
  };

  it("resumes after a failure part way: committed chunks stay, the rest completes, nothing is created twice", async () => {
    const id = await stagedBatch("R", 5);
    await committing(id);
    const crash = new Error("worker died");
    await expect(commitBatch(A(), id, { chunkSize: 2, afterChunk: (_e, i) => { if (i === 1) throw crash; } })).rejects.toBe(crash);
    // Two chunks of two are in; the batch is still committing.
    expect(await targets("customer")).toBe(4);
    const mid = await as(owner).migration.batches.get({ batchId: id });
    expect(mid.status).toBe("committing");
    expect(entityRow(mid, "customers")).toMatchObject({ committed: 4, wouldCreate: 1 });
    // Run again (the job's retry): it carries on and finishes.
    const summary = await commitBatch(A(), id, { chunkSize: 2 });
    expect(summary).toMatchObject({ created: 1, alreadyImported: 0, failed: 0 });
    expect(await targets("customer")).toBe(5);
    expect((await as(owner).migration.batches.get({ batchId: id })).status).toBe("committed");
    // And again: nothing to do.
    expect(await commitBatch(A(), id)).toMatchObject({ skipped: true });
    expect(await targets("customer")).toBe(5);
  });

  it("two commits at once create each row once", async () => {
    const id = await stagedBatch("P", 6);
    await committing(id);
    await Promise.all([commitBatch(A(), id, { chunkSize: 2 }), commitBatch(A(), id, { chunkSize: 2 })]);
    expect(await targets("customer")).toBe(5 + 6);
    expect((await as(owner).migration.batches.get({ batchId: id })).status).toBe("committed");
  });

  it("gives up on the last attempt: the batch fails with an exception owned by who started it, and a commit resumes it", async () => {
    const id = await stagedBatch("F", 3);
    await committing(id);
    flags.throwAlways = true;
    const commitJob = jobs.find((j) => j.type === "migration.commit")!;
    const jobCtx = { ...A(), db: t.app, jobId: randomUUID(), attempt: 3, heartbeat: async () => undefined };
    await expect(commitJob.run(jobCtx, { batchId: id })).resolves.toMatchObject({ gaveUp: true });
    flags.throwAlways = false;
    const failed = await as(owner).migration.batches.get({ batchId: id });
    expect(failed.status).toBe("failed");
    expect(failed.failureReason).toMatch(/loader broke on F1/);
    const [exception] = await t.admin.execute<{ type: string; owner_user_id: string; status: string; source: string }>(sql`select type, owner_user_id, status, source from kernel.exception where dedupe_key = ${`migration.batch:${id}`}`);
    expect(exception).toMatchObject({ type: "IMPORT_FAILURE", owner_user_id: owner.userId, status: "open", source: "migration" });
    expect(await targets("customer")).toBe(11);
    // Resume: failed -> committing -> committed, and the exception closes.
    const done = await commit(owner, id);
    expect(done.status).toBe("committed");
    expect(await targets("customer")).toBe(14);
    const [after] = await t.admin.execute<{ status: string }>(sql`select status from kernel.exception where dedupe_key = ${`migration.batch:${id}`}`);
    expect(after!.status).toBe("resolved");
  });

  it("a row the target refuses is a failed row with its reason; the batch fails visibly and a later commit retries it", async () => {
    const id = await stagedBatch("E", 3);
    flags.rowError.add("E2");
    await committing(id);
    await commitBatch(A(), id);
    const failed = await as(owner).migration.batches.get({ batchId: id });
    expect(failed.status).toBe("failed");
    expect(entityRow(failed, "customers")).toMatchObject({ committed: 2, failed: 1 });
    expect((await as(owner).migration.errors.list({ batchId: id })).map((e) => [e.legacyId, e.message, e.stage])).toEqual([["E2", "The target refused this customer", "commit"]]);
    flags.rowError.clear();
    const done = await commit(owner, id);
    expect(done.status).toBe("committed");
    expect(entityRow(done, "customers")).toMatchObject({ committed: 3, failed: 0 });
  });
});

describe("rollback refusals (Q-02)", () => {
  it("refuses while a later batch depends on it, and when the target says rows are in use; nothing is removed", async () => {
    const base = await newBatch(owner, "Base");
    await upload(owner, base, "categories.csv", text(csv(["legacy_id", "name"], [["BK1", "Base category"]])));
    await upload(owner, base, "customers.csv", text(csv(["legacy_id", "name", "category_legacy_id"], [["BC1", "Base customer", "BK1"], ["BC2", "Other customer", ""]])));
    await stageBatch(A(), memory.storage, base);
    await validate(owner, base);
    await as(owner).migration.batches.dryRun({ batchId: base });
    expect((await commit(owner, base)).status).toBe("committed");

    const later = await newBatch(owner, "Balances later");
    await upload(owner, later, "accounts.csv", text(csv(["legacy_id", "customer_legacy_id", "balance"], [["BA1", "BC1", "700"]])));
    await stageBatch(A(), memory.storage, later);
    await validate(owner, later);
    await as(owner).migration.batches.dryRun({ batchId: later });
    expect((await commit(owner, later)).status).toBe("committed");
    const before = await targets();

    await expectCode(as(owner).migration.batches.rollback({ batchId: base, reason: "Oops" }), "PRECONDITION_FAILED", /"Balances later" was imported after this batch and its accounts depend on it/);
    expect(await targets()).toBe(before);

    // Data made outside the pipeline that points at a customer blocks it too, with the legacy id and the reason.
    const customerId = (await t.admin.execute<{ flowless_id: string }>(sql`select flowless_id from migration.legacy_map where legacy_id = 'BC2' and rolled_back_at is null`))[0]!.flowless_id;
    expect((await as(owner).migration.batches.rollback({ batchId: later, reason: "Undo balances" })).removed).toBe(1);
    await t.admin.execute(sql`insert into public.mig_target (organization_id, kind, name, ref) values (${tenants.a.id}, 'account', 'made by hand', ${customerId})`);
    await expectCode(as(owner).migration.batches.rollback({ batchId: base, reason: "Oops" }), "PRECONDITION_FAILED", /BC2 \(an account uses it\)/);
    expect(await mapCount()).toBeGreaterThanOrEqual(3);
    await t.admin.execute(sql`delete from public.mig_target where name = 'made by hand'`);
    expect((await as(owner).migration.batches.rollback({ batchId: base, reason: "Now clear" })).removed).toBe(3);
  });
});

describe("staging problems", () => {
  it("records a file it cannot place as an error, refuses history in tier A, and fails a batch with nothing to stage", async () => {
    const id = await newBatch(owner, "Odd files");
    await upload(owner, id, "mystery.csv", text(csv(["a"], [["1"]])));
    await upload(owner, id, "reading_history.csv", text(csv(["legacy_id"], [["R1"]])));
    await upload(owner, id, "customers.csv", text(csv(["legacy_id", "name"], [["OC1", "Fine"]])));
    const summary = await stageBatch(A(), memory.storage, id);
    expect(summary.fileErrors).toHaveLength(2);
    expect(summary.fileErrors.join(" ")).toMatch(/mystery\.csv: Cannot tell what this table holds/);
    expect(summary.fileErrors.join(" ")).toMatch(/reading_history\.csv: This batch is tier A.*does not include reading history/);
    const view = await as(owner).migration.batches.get({ batchId: id });
    expect(view.status).toBe("staged");
    expect(view.errorCount).toBe(2);
    expect((await as(owner).migration.errors.report({ batchId: id })).csv).toContain("mystery.csv");
    // File problems count as problems at the commit gate.
    await validate(owner, id);
    await as(owner).migration.batches.dryRun({ batchId: id });
    await expectCode(as(owner).migration.batches.commit({ batchId: id }), "PRECONDITION_FAILED", /2 problems/);

    const empty = await newBatch(owner, "Nothing");
    await upload(owner, empty, "unknown.csv", text(csv(["a"], [["1"]])));
    expect(await stageBatch(A(), memory.storage, empty)).toMatchObject({ rows: 0 });
    const failed = await as(owner).migration.batches.get({ batchId: empty });
    expect(failed.status).toBe("failed");
    const [exception] = await t.admin.execute<{ type: string; owner_user_id: string }>(sql`select type, owner_user_id from kernel.exception where dedupe_key = ${`migration.batch:${empty}`}`);
    expect(exception).toMatchObject({ type: "IMPORT_FAILURE", owner_user_id: owner.userId });
  });

  it("reads a zip of CSV files and a large table split into parts, numbering rows on", async () => {
    const { zipSync, strToU8 } = await import("fflate");
    const id = await newBatch(owner, "Zip and parts");
    await upload(owner, id, "export.zip", zipSync({ "categories.csv": strToU8(csv(["legacy_id", "name"], [["ZK1", "From zip"]])) }), "application/zip");
    await upload(owner, id, "customers_001.csv", text(csv(["legacy_id", "name"], [["ZC1", "One"], ["ZC2", "Two"]])));
    await upload(owner, id, "customers_002.csv", text(csv(["legacy_id", "name"], [["ZC3", "Three"]])));
    expect(await stageBatch(A(), memory.storage, id)).toMatchObject({ tables: 3, rows: 4, fileErrors: [] });
    const rows = await t.admin.execute<{ row_number: number; legacy_id: string | null }>(sql`select row_number, raw->>'legacy_id' as legacy_id from migration.staged_row where batch_id = ${id} and entity = 'customers' order by row_number`);
    expect(rows.map((r) => [r.row_number, r.legacy_id])).toEqual([[1, "ZC1"], [2, "ZC2"], [3, "ZC3"]]);
    const view = await as(owner).migration.batches.get({ batchId: id });
    expect(view.files.filter((f) => f.entity === "customers").map((f) => f.part)).toEqual([1, 2]);
    await validate(owner, id);
    expect(entityRow(await as(owner).migration.batches.get({ batchId: id }), "customers")).toMatchObject({ wouldCreate: 3 });
  });
});

describe("templates (Q-01)", () => {
  it("offers templates only for entities with a loader whose module is licensed", async () => {
    expect((await as(owner).migration.templates.list()).map((e) => e.entity)).toEqual(["hierarchy", "categories", "customers", "contacts", "accounts", "service_points", "parallel_run_legacy"]);
    expect((await as(ownerB).migration.templates.list()).map((e) => e.entity)).toEqual(["hierarchy", "categories", "customers", "parallel_run_legacy"]);
    const download = await as(owner).migration.templates.download({ entity: "accounts" });
    expect(download).toEqual({ fileName: "accounts-template.csv", csv: "\uFEFFlegacy_id,customer_legacy_id,balance\r\n" });
    await expectCode(as(ownerB).migration.templates.download({ entity: "accounts" }), "NOT_FOUND");
    await expectCode(as(owner).migration.templates.download({ entity: "meters" }), "NOT_FOUND");
  });
});

describe("tenant isolation and permissions (NF-01, NF-03)", () => {
  it("keeps one organization's batches, map and uploads from another, which can import the same legacy ids", async () => {
    const mine = await newBatch(owner, "Only mine");
    await expectCode(as(ownerB).migration.batches.get({ batchId: mine }), "NOT_FOUND");
    await expectCode(as(ownerB).migration.batches.commit({ batchId: mine }), "NOT_FOUND");
    await expectCode(as(ownerB).migration.batches.rollback({ batchId: mine, reason: "x" }), "NOT_FOUND");
    await expectCode(as(ownerB).migration.errors.report({ batchId: mine }), "NOT_FOUND");
    expect((await as(ownerB).migration.batches.list()).map((b) => b.id)).not.toContain(mine);
    // B cannot attach files to A's batch.
    await expectCode(as(ownerB).files.announce({ id: randomUUID(), subjectKind: "import_batch", subjectId: mine, fileName: "x.csv", mimeType: "text/csv", sizeBytes: 3 }), "NOT_FOUND");
    // The same batch id cannot be taken over from the other side either.
    await expectCode(as(ownerB).migration.batches.create({ id: mine, name: "Steal", tier: "A" }), "CONFLICT");
    // And B imports the same legacy ids independently.
    const theirs = await newBatch(ownerB, "B import");
    await upload(ownerB, theirs, "categories.csv", text(CATEGORIES));
    const ctxB = ctxFor(tenants.b.id);
    await stageBatch(ctxB, memory.storage, theirs);
    await as(ownerB).migration.batches.validate({ batchId: theirs });
    await runJobs(t.app, jobs);
    await as(ownerB).migration.batches.dryRun({ batchId: theirs });
    await as(ownerB).migration.batches.commit({ batchId: theirs, allowErrors: true });
    await runJobs(t.app, jobs);
    const rows = await t.admin.execute<{ organization_id: string; n: number }>(sql`select organization_id, count(*)::int as n from migration.legacy_map where legacy_id = 'K1' and rolled_back_at is null group by organization_id`);
    expect(rows.map((r) => r.organization_id)).toEqual([tenants.b.id]);
    expect((await as(owner).migration.batches.list()).map((b) => b.id)).not.toContain(theirs);
  });

  it("needs migration permissions: a clerk has none, a manager can run but not roll back, and an unlicensed organization finds nothing", async () => {
    await expectCode(as(clerk).migration.batches.list(), "FORBIDDEN");
    await expectCode(as(clerk).migration.batches.create({ id: randomUUID(), name: "x", tier: "A" }), "FORBIDDEN");
    const id = await newBatch(manager, "Manager's");
    await expectCode(as(manager).migration.batches.rollback({ batchId: id, reason: "x" }), "FORBIDDEN");
    await expectCode(as(clerk).files.announce({ id: randomUUID(), subjectKind: "import_batch", subjectId: id, fileName: "x.csv", mimeType: "text/csv", sizeBytes: 3 }), "NOT_FOUND");
    await setEntitlements(t.app, tenants.b.id, []);
    await expectCode(as(ownerB).migration.batches.list(), "NOT_FOUND");
    await setEntitlements(t.app, tenants.b.id, ["migration"]);
  });
});
