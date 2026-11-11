import { area, route } from "@flowless/db";
import { AREA_LEVELS } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { eq, inArray } from "drizzle-orm";
import { createArea, createRoute } from "./hierarchy";
import { defineImportLoader, type CommitResult } from "./import-loader-registry";
import { RowReader } from "./import-values";
import { isForeignKeyViolation } from "./pg-errors";

/*
 * The import loader for the kernel hierarchy (K-02, Q-03): schemes, zones, sub-zones, DMAs and routes in one table.
 * `kind` says which; `parent_legacy_id` is the parent area (or the route group for a route) and `area_legacy_id`
 * the area a route serves. Area and route ids share the `hierarchy` legacy id space, so a legacy id is unique across
 * the file. Rows go through the same `createArea` / `createRoute` the screens use, so the parent rules and the audit
 * trail apply; parents must come before their children in the file (a parent in the same chunk is found wherever it is).
 */

const KINDS = [...AREA_LEVELS, "route"] as const;

const message = (error: unknown) => (error instanceof TRPCError ? error.message : error instanceof Error ? error.message : String(error));

export const hierarchyLoader = defineImportLoader({
  entity: "hierarchy",
  module: "kernel",
  columns: [
    { key: "kind", label: "Kind", required: true, description: "scheme, zone, sub_zone, dma or route.", example: "zone" },
    { key: "code", label: "Code", required: true, description: "Unique among areas of the same kind (among all routes for a route). Up to 32 characters.", example: "KW-Z1" },
    { key: "name", label: "Name", required: true, example: "Kahawa West Zone 1" },
    { key: "parent_legacy_id", label: "Parent legacy ID", required: false, description: "The legacy id of the parent area (a route group for a route). A scheme has none; zones, sub-zones and DMAs need one.", example: "S1" },
    { key: "area_legacy_id", label: "Area legacy ID", required: false, description: "Routes only: the legacy id of the area the route serves.", example: "Z1" },
  ],

  async validate(row, ctx) {
    const r = new RowReader(row);
    const kind = r.choice("kind", KINDS, { required: true });
    const code = r.text("code", { required: true, max: 32 });
    const name = r.text("name", { required: true, max: 120 });
    const parent = r.text("parent_legacy_id");
    const areaRef = r.text("area_legacy_id");
    if (kind === "scheme" && parent) r.fail("parent_legacy_id", "A scheme has no parent");
    if (kind && kind !== "scheme" && kind !== "route" && !parent) r.fail("parent_legacy_id", `A ${kind.replace("_", "-")} needs a parent`);
    if (kind && kind !== "route" && areaRef) r.fail("area_legacy_id", "Only a route has an area");
    if (parent && !(await ctx.exists("hierarchy", parent))) r.fail("parent_legacy_id", `Parent "${parent}" is not in this file and was not imported before`);
    if (areaRef && !(await ctx.exists("hierarchy", areaRef))) r.fail("area_legacy_id", `Area "${areaRef}" is not in this file and was not imported before`);
    return r.done({ kind, code, name, parent, areaRef });
  },

  async commit(tx, rows, ctx) {
    const local = new Map<string, string>();
    const find = async (legacyId: string) => local.get(legacyId) ?? (await ctx.resolve("hierarchy", legacyId));
    const results = new Map<string, CommitResult>();
    let pending = [...rows];
    // Children after parents inside the chunk: repeat while a pass makes progress.
    while (pending.length) {
      const next: typeof pending = [];
      for (const row of pending) {
        const m = row.mapped as { kind: (typeof KINDS)[number]; code: string; name: string; parent: string | null; areaRef: string | null };
        const parentId = m.parent ? await find(m.parent) : null;
        const areaId = m.areaRef ? await find(m.areaRef) : null;
        if ((m.parent && !parentId) || (m.areaRef && !areaId)) {
          next.push(row);
          continue;
        }
        try {
          const id = await tx.transaction(async (nested) => {
            const env = { tx: nested, organizationId: ctx.organizationId, audit: ctx.env.audit };
            return m.kind === "route"
              ? (await createRoute(env, { code: m.code, name: m.name, parentId, areaId })).id
              : (await createArea(env, { level: m.kind, code: m.code, name: m.name, parentId })).id;
          });
          local.set(row.legacyId, id);
          results.set(row.legacyId, { legacyId: row.legacyId, flowlessId: id });
        } catch (error) {
          results.set(row.legacyId, { legacyId: row.legacyId, error: message(error) });
        }
      }
      if (next.length === pending.length) {
        for (const row of next) {
          const m = row.mapped as { parent: string | null; areaRef: string | null };
          const missing = m.parent && !(await find(m.parent)) ? m.parent : m.areaRef;
          results.set(row.legacyId, { legacyId: row.legacyId, error: `"${missing}" has not been created (it failed, or comes later in the file; list parents before their children)` });
        }
        break;
      }
      pending = next;
    }
    return rows.map((r) => results.get(r.legacyId)!);
  },

  async rollback(tx, items) {
    const ids = items.map((i) => i.flowlessId);
    const areaIds = new Set((await tx.select({ id: area.id }).from(area).where(inArray(area.id, ids))).map((a) => a.id));
    const routeIds = new Set((await tx.select({ id: route.id }).from(route).where(inArray(route.id, ids))).map((a) => a.id));
    const remaining = items.filter((i) => areaIds.has(i.flowlessId) || routeIds.has(i.flowlessId));
    let left = [...remaining];
    const why = new Map<string, string>();
    // Children go before their parents: repeat while a pass removes something.
    for (;;) {
      const stuck: typeof left = [];
      for (const item of left) {
        try {
          await tx.transaction(async (nested) => {
            if (routeIds.has(item.flowlessId)) await nested.delete(route).where(eq(route.id, item.flowlessId));
            else await nested.delete(area).where(eq(area.id, item.flowlessId));
          });
        } catch (error) {
          if (!isForeignKeyViolation(error)) throw error;
          why.set(item.legacyId, "other records still use it (child areas or routes, service points, DMAs, work orders or scopes)");
          stuck.push(item);
        }
      }
      if (stuck.length === left.length || stuck.length === 0) {
        left = stuck;
        break;
      }
      left = stuck;
    }
    return { blocked: left.map((i) => ({ legacyId: i.legacyId, reason: why.get(i.legacyId)! })) };
  },
});
