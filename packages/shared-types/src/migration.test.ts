import { describe, expect, it } from "vitest";
import { DEFAULT_ROLES, PERMISSIONS } from "./permissions";
import { FILE_MIME_TYPES } from "./files";
import { MODULE_KEYS } from "./modules";
import { IMPORT_BATCH_MOVES, IMPORT_BATCH_STATUSES, IMPORT_ENTITIES, IMPORT_ENTITY_KEYS, canMoveImportBatch, importEntityOrder, tierAllows } from "./migration";

describe("migration vocabulary", () => {
  it("is a licensable module with read, run and rollback permissions, rollback only for owner and admin", () => {
    expect(MODULE_KEYS).toContain("migration");
    expect(PERMISSIONS).toEqual(expect.arrayContaining(["migration:read", "migration:run", "migration:rollback"]));
    expect(DEFAULT_ROLES.manager).toContain("migration:run");
    expect(DEFAULT_ROLES.manager).not.toContain("migration:rollback");
    expect(DEFAULT_ROLES.manager).not.toContain("migration:accept_variance");
    expect(DEFAULT_ROLES.owner).toContain("migration:accept_variance");
    expect(DEFAULT_ROLES.clerk).not.toContain("migration:read");
    expect(DEFAULT_ROLES.owner).toContain("migration:rollback");
  });

  it("moves a batch forward through the pipeline, can resume a failed commit, and ends at rolled back", () => {
    expect(Object.keys(IMPORT_BATCH_MOVES).sort()).toEqual([...IMPORT_BATCH_STATUSES].sort());
    expect(canMoveImportBatch("uploading", "staged")).toBe(true);
    expect(canMoveImportBatch("dry_run_ready", "committing")).toBe(true);
    expect(canMoveImportBatch("failed", "committing")).toBe(true);
    expect(canMoveImportBatch("committed", "rolled_back")).toBe(true);
    expect(canMoveImportBatch("staged", "committing")).toBe(false);
    expect(canMoveImportBatch("committed", "committing")).toBe(false);
    expect(IMPORT_BATCH_MOVES.rolled_back).toEqual([]);
  });

  it("orders entities by dependency (Q-03) and keeps history out of tier A (Q-04)", () => {
    expect(IMPORT_ENTITY_KEYS.slice(0, 4)).toEqual(["hierarchy", "categories", "tariffs", "charge_items"]);
    expect(importEntityOrder("charge_items")).toBeLessThan(importEntityOrder("customers"));
    expect(importEntityOrder("customers")).toBeLessThan(importEntityOrder("accounts"));
    expect(importEntityOrder("accounts")).toBeLessThan(importEntityOrder("service_points"));
    expect(importEntityOrder("last_readings")).toBeLessThan(importEntityOrder("opening_balances"));
    expect(importEntityOrder("opening_balances")).toBeLessThan(importEntityOrder("reading_history"));
    expect(IMPORT_ENTITIES.filter((e) => !tierAllows("A", e.key)).map((e) => e.key)).toEqual(["reading_history", "invoice_history", "payment_history", "adjustment_history"]);
    expect(IMPORT_ENTITIES.every((e) => tierAllows("B", e.key) && tierAllows("C", e.key))).toBe(true);
  });

  it("lets Excel and zip files go through the file service", () => {
    expect(FILE_MIME_TYPES).toEqual(expect.arrayContaining(["application/zip", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]));
  });
});
