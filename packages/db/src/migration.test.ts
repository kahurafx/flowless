import { IMPORT_BATCH_STATUSES, canMoveImportBatch } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transaction } from "./client";
import { importBatch, importError, importFile, legacyMap, stagedRow } from "./schema";
import { withTenant } from "./tenant";
import { startTestDatabase, tenants, type TestDatabase } from "./testing";

const pgError = (pattern: RegExp) => ({ cause: { message: expect.stringMatching(pattern) } });

let t: TestDatabase;
beforeAll(async () => {
  t = await startTestDatabase();
});
afterAll(() => t?.stop());

const asA = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app, tenants.a.id, fn);
const asB = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app, tenants.b.id, fn);

async function newBatch(org: string = tenants.a.id) {
  const id = randomUUID();
  await withTenant(t.app, org, (tx) => tx.insert(importBatch).values({ id, organizationId: org, name: "Legacy", tier: "A", createdByUserId: randomUUID() }));
  return id;
}

describe("migration.import_batch (Q-02)", () => {
  it("mirrors IMPORT_BATCH_MOVES in the database function", async () => {
    for (const from of IMPORT_BATCH_STATUSES) {
      for (const to of IMPORT_BATCH_STATUSES) {
        if (from === to) continue;
        const rows = await t.admin.execute<{ ok: boolean }>(sql`select migration.is_valid_batch_move(${from}, ${to}) as ok`);
        expect(rows[0]!.ok, `${from} -> ${to}`).toBe(canMoveImportBatch(from, to));
      }
    }
  });

  it("refuses an invalid move, a delete, and changes to the tier", async () => {
    const id = await newBatch();
    await expect(asA((tx) => tx.execute(sql`update migration.import_batch set status = 'committed' where id = ${id}`))).rejects.toMatchObject(pgError(/cannot move/));
    await asA((tx) => tx.execute(sql`update migration.import_batch set status = 'staged' where id = ${id}`));
    await expect(asA((tx) => tx.execute(sql`update migration.import_batch set tier = 'C' where id = ${id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from migration.import_batch where id = ${id}`))).rejects.toMatchObject(pgError(/permission denied/));
  });

  it("hides another organization's batch and refuses writing one into it", async () => {
    const id = await newBatch(tenants.b.id);
    expect(await asA((tx) => tx.select().from(importBatch).where(sql`id = ${id}`))).toEqual([]);
    await expect(asA((tx) => tx.insert(importBatch).values({ id: randomUUID(), organizationId: tenants.b.id, name: "x", tier: "A", createdByUserId: randomUUID() }))).rejects.toBeTruthy();
  });
});

describe("migration staging and legacy_map (Q-07)", () => {
  it("keeps raw cells, errors and files insert-only; only validation columns of a row change", async () => {
    const batch = await newBatch();
    const [file] = await asA((tx) => tx.insert(importFile).values({ organizationId: tenants.a.id, batchId: batch, fileId: randomUUID(), fileName: "c.csv", entity: "customers", part: 1, headers: ["id"], rowCount: 1 }).returning());
    const [row] = await asA((tx) => tx.insert(stagedRow).values({ organizationId: tenants.a.id, batchId: batch, importFileId: file!.id, entity: "customers", rowNumber: 1, sourceRow: 2, raw: { id: "1" } }).returning());
    await asA((tx) => tx.execute(sql`update migration.staged_row set status = 'valid', mapped = '{"a":1}'::jsonb where id = ${row!.id}`));
    await expect(asA((tx) => tx.execute(sql`update migration.staged_row set raw = '{}'::jsonb where id = ${row!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from migration.staged_row where id = ${row!.id}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.insert(stagedRow).values({ organizationId: tenants.a.id, batchId: batch, importFileId: file!.id, entity: "customers", rowNumber: 1, sourceRow: 3, raw: {} }))).rejects.toMatchObject(pgError(/staged_row_number_unique|duplicate key/));
    await asA((tx) => tx.insert(importError).values({ organizationId: tenants.a.id, batchId: batch, message: "bad", run: 1, stage: "validate" }));
    await expect(asA((tx) => tx.execute(sql`update migration.import_error set message = 'ok'`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`update migration.import_file set row_count = 5`))).rejects.toMatchObject(pgError(/permission denied/));
    // Charge items are an import entity too (0071 widened the check).
    await expect(asA((tx) => tx.insert(importFile).values({ organizationId: tenants.a.id, batchId: batch, fileId: randomUUID(), fileName: "ci.csv", entity: "charge_items", part: 1, headers: ["id"], rowCount: 1 }))).resolves.toBeTruthy();
  });

  it("is unique per organization, entity and live legacy id; a rollback frees the id once", async () => {
    const batch = await newBatch();
    const map = (legacyId: string) => ({ organizationId: tenants.a.id as string, entity: "customers" as const, legacyId, flowlessId: randomUUID(), batchId: batch });
    const [first] = await asA((tx) => tx.insert(legacyMap).values(map("L1")).returning());
    await expect(asA((tx) => tx.insert(legacyMap).values(map("L1")))).rejects.toMatchObject(pgError(/legacy_map_live_unique|duplicate key/));
    expect(await asA((tx) => tx.insert(legacyMap).values(map("L1")).onConflictDoNothing().returning())).toEqual([]);
    const batchB = await newBatch(tenants.b.id);
    await asB((tx) => tx.insert(legacyMap).values({ ...map("L1"), organizationId: tenants.b.id, batchId: batchB }));
    await asA((tx) => tx.execute(sql`update migration.legacy_map set rolled_back_at = now() where id = ${first!.id}`));
    await asA((tx) => tx.insert(legacyMap).values(map("L1")));
    await expect(asA((tx) => tx.execute(sql`update migration.legacy_map set rolled_back_at = null where id = ${first!.id}`))).rejects.toMatchObject(pgError(/cannot change again/));
    await expect(asA((tx) => tx.execute(sql`update migration.legacy_map set legacy_id = 'x'`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from migration.legacy_map`))).rejects.toMatchObject(pgError(/permission denied/));
  });
});

describe("migration.legacy_comparison (Q-10)", () => {
  const insert = (batch: string, org: string = tenants.a.id, over: Partial<{ account: string; period: string; legacyId: string }> = {}) =>
    sql`insert into migration.legacy_comparison (organization_id, batch_id, legacy_id, account_legacy_id, period, legacy_billed)
        values (${org}, ${batch}, ${over.legacyId ?? randomUUID()}, ${over.account ?? "A1"}, ${over.period ?? "2024-07"}, 1000)`;

  it("is insert-only; a rollback may stamp rolled_back_at once, which frees the account and period", async () => {
    const batch = await newBatch();
    await asA((tx) => tx.execute(insert(batch)));
    await expect(asA((tx) => tx.execute(insert(batch)))).rejects.toMatchObject(pgError(/legacy_comparison_live_unique/));
    await expect(asA((tx) => tx.execute(sql`update migration.legacy_comparison set legacy_billed = 1 where batch_id = ${batch}`))).rejects.toMatchObject(pgError(/permission denied/));
    await expect(asA((tx) => tx.execute(sql`delete from migration.legacy_comparison where batch_id = ${batch}`))).rejects.toMatchObject(pgError(/permission denied/));
    await asA((tx) => tx.execute(sql`update migration.legacy_comparison set rolled_back_at = now() where batch_id = ${batch}`));
    await expect(asA((tx) => tx.execute(sql`update migration.legacy_comparison set rolled_back_at = null where batch_id = ${batch}`))).rejects.toMatchObject(pgError(/cannot change again/));
    await asA((tx) => tx.execute(insert(batch)));
  });

  it("checks the period and is invisible to other organizations", async () => {
    const batch = await newBatch();
    await expect(asA((tx) => tx.execute(insert(batch, tenants.a.id, { period: "2024-13", account: "A9" })))).rejects.toMatchObject(pgError(/legacy_comparison_period_valid/));
    await asA((tx) => tx.execute(insert(batch, tenants.a.id, { account: "A7" })));
    expect(await asB((tx) => tx.execute(sql`select 1 from migration.legacy_comparison`))).toHaveLength(0);
    await expect(asB((tx) => tx.execute(insert(batch, tenants.a.id, { account: "A8" })))).rejects.toMatchObject(pgError(/row-level security|violates/));
  });
});
