import { account, accountCommand, accountHolder, servicePoint } from "@flowless/db/schema/accounts";
import { type CommercialStatus, type ServicePointStatus, type ServiceState } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { defineImportLoader, type CommitResult, type EntityLoader } from "../../kernel/import-loader-registry";
import { RowReader } from "../../kernel/import-values";
import { isForeignKeyViolation } from "../../kernel/pg-errors";
import { tidy } from "../../kernel/text";
import { logChange, reload } from "./account-changes";
import { fingerprintOfRequest } from "./command-log";
import type { Viewer } from "./access";
import { assertMembershipClass } from "./memberships";
import { openAccount } from "./open-account";
import { createServicePoint } from "./service-points";
import { organizationToday } from "../../kernel/regional";

/*
 * Import loaders for accounts and service points (C-02, C-03, C-12; Q-03, Q-05, Q-07). Accounts are opened through
 * `openAccount` (the number exactly as the legacy system had it, nothing taken from the counter) and land in their
 * legacy state: no activation gate, application workflow or notification runs. The account's command log starts
 * with one `import` row (from-state = to-state, source `import`) that carries the legacy words, and
 * `status_command_id` points at it. Rollback deletes what the batch made (migration 0072 lets the delete through
 * only inside an import rollback) and refuses accounts that have changed since.
 */

const message = (error: unknown) => (error instanceof TRPCError ? error.message : error instanceof Error ? error.message : String(error));
const fold = (v: string) => v.trim().toLowerCase().replace(/[\s-]+/g, "_");

/**
 * The documented mapping from the words a legacy system uses to Flowless states. A cell is read ignoring case, with
 * spaces and dashes as underscores. A word that is not listed is an error naming the accepted words; the file is
 * fixed (or the words replaced) instead of guessing.
 */
export const LEGACY_COMMERCIAL_WORDS: Readonly<Record<CommercialStatus, readonly string[]>> = {
  NEW: ["new", "applied", "application", "pending", "prospect"],
  PENDING_PAYMENT: ["pending_payment", "awaiting_payment", "unpaid_connection"],
  ACTIVE: ["active", "live", "in_service", "open", "current"],
  DORMANT: ["dormant", "inactive", "suspended", "idle"],
  TERMINATED: ["terminated", "closed", "cancelled", "deactivated", "finished"],
};
export const LEGACY_SERVICE_WORDS: Readonly<Record<ServiceState, readonly string[]>> = {
  CONNECTED: ["connected", "on", "supplied", "flowing", "live"],
  DISCONNECTED: ["disconnected", "off", "cut", "cut_off", "disconnect"],
};
export const LEGACY_POINT_WORDS: Readonly<Record<ServicePointStatus, readonly string[]>> = {
  PLANNED: ["planned", "new", "pending", "proposed"],
  CONNECTED: ["connected", "active", "live", "on", "supplied"],
  DISCONNECTED: ["disconnected", "off", "cut", "cut_off", "inactive"],
  DECOMMISSIONED: ["decommissioned", "removed", "closed", "abandoned"],
};

function mapWord<T extends string>(table: Readonly<Record<T, readonly string[]>>, raw: string): T | null {
  const word = fold(raw);
  for (const [state, words] of Object.entries(table) as [T, readonly string[]][]) if (state.toLowerCase() === word || words.includes(word)) return state;
  return null;
}
const accepted = (table: Readonly<Record<string, readonly string[]>>) => Object.entries(table).map(([state, words]) => `${words.join("/")} = ${state}`).join("; ");

const wholeOrg = (userId: string): Viewer => ({ userId, scope: { kind: "all" } });
const noonUtc = (isoDate: string) => new Date(`${isoDate}T12:00:00Z`);

interface AccountMapped {
  number: string;
  customer: string;
  category: string | null;
  parent: string | null;
  commercial: CommercialStatus;
  service: ServiceState;
  serviceReason: string | null;
  openedDate: string | null;
  membershipClass: string | null;
  legacyCommercial: string;
  legacyService: string | null;
}

const DEFAULT_REASON: Record<CommercialStatus, string> = {
  NEW: "Imported: the legacy account had not started service",
  PENDING_PAYMENT: "Imported: the legacy account was waiting for payment",
  ACTIVE: "Imported: disconnected in the legacy system",
  DORMANT: "Imported: disconnected in the legacy system",
  TERMINATED: "Imported: the legacy account was terminated",
};

export const accountsLoader = defineImportLoader({
  entity: "accounts",
  module: "accounts",
  columns: [
    { key: "account_number", label: "Account number", required: true, description: "Kept exactly as the legacy system had it (upper-cased); nothing is renumbered.", example: "1008" },
    { key: "customer_legacy_id", label: "Customer legacy ID", required: true, description: "The holder (in this batch's customers or imported before).", example: "C1" },
    { key: "category_legacy_id", label: "Category legacy ID", required: false, description: "The customer category (Tariffs); the tariff follows from it.", example: "K1" },
    { key: "parent_account_legacy_id", label: "Parent account legacy ID", required: false, description: "Makes this a child account (a member of a scheme account). Keeps its own number.", example: "" },
    { key: "commercial_status", label: "Commercial status", required: true, description: `Legacy words are mapped: ${accepted(LEGACY_COMMERCIAL_WORDS)}.`, example: "active" },
    { key: "service_status", label: "Service status", required: false, description: `Legacy words are mapped: ${accepted(LEGACY_SERVICE_WORDS)}. Blank: connected for an active account, otherwise disconnected.`, example: "connected" },
    { key: "service_status_reason", label: "Service status reason", required: false, description: "Why the service is disconnected (a default is written when blank).", example: "" },
    { key: "opened_date", label: "Opened date", required: false, description: "When the account was opened, e.g. 2019-04-15 or 15/04/2019. Blank: the import date.", example: "2019-04-15" },
    { key: "membership_class", label: "Membership class", required: false, description: "A class of this organization's membership setting; child accounts only.", example: "" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const number = r.text("account_number", { required: true, max: 40 })?.toUpperCase() ?? null;
    if (number && !/^[A-Z0-9][A-Z0-9/._-]*$/.test(number)) r.fail("account_number", `account_number "${number}" may hold only letters, digits and / . _ - (no spaces)`);
    const customer = r.text("customer_legacy_id", { required: true });
    const category = r.text("category_legacy_id");
    const parent = r.text("parent_account_legacy_id");
    const commercialRaw = r.text("commercial_status", { required: true });
    const serviceRaw = r.text("service_status");
    const reasonText = r.text("service_status_reason", { max: 500 });
    const openedDate = r.date("opened_date");
    const klass = r.text("membership_class", { max: 60 });

    const commercial = commercialRaw ? mapWord(LEGACY_COMMERCIAL_WORDS, commercialRaw) : null;
    if (commercialRaw && !commercial) r.fail("commercial_status", `commercial_status "${commercialRaw}" is not a known status; use ${accepted(LEGACY_COMMERCIAL_WORDS)}`);
    let service = serviceRaw ? mapWord(LEGACY_SERVICE_WORDS, serviceRaw) : null;
    if (serviceRaw && !service) r.fail("service_status", `service_status "${serviceRaw}" is not a known status; use ${accepted(LEGACY_SERVICE_WORDS)}`);
    if (commercial && !serviceRaw) service = commercial === "ACTIVE" ? "CONNECTED" : "DISCONNECTED";
    if (commercial && service === "CONNECTED" && commercial !== "ACTIVE" && commercial !== "DORMANT") r.fail("service_status", `A ${commercial} account cannot have its service connected (only ACTIVE or DORMANT can)`);
    if (openedDate && openedDate > (await organizationToday(ctx.tx))) r.fail("opened_date", "opened_date is in the future");

    if (customer && !(await ctx.exists("customers", customer))) r.fail("customer_legacy_id", `Customer "${customer}" is not in this batch and was not imported before`);
    if (category && !(await ctx.exists("categories", category))) r.fail("category_legacy_id", `Category "${category}" is not in this batch and was not imported before`);
    if (parent) {
      if (parent === row.legacy_id?.trim()) r.fail("parent_account_legacy_id", "An account cannot be its own parent");
      else if (!(await ctx.exists("accounts", parent))) r.fail("parent_account_legacy_id", `Parent account "${parent}" is not in this batch and was not imported before`);
    }
    if (klass) {
      if (!parent) r.fail("membership_class", "A membership class belongs to a child account: give the parent account legacy ID");
      else {
        try {
          await assertMembershipClass(ctx.tx, klass, true);
        } catch (error) {
          r.fail("membership_class", message(error));
        }
      }
    }
    if (number) {
      const [taken] = await ctx.tx.select({ id: account.id }).from(account).where(eq(account.number, number));
      if (taken) {
        const own = row.legacy_id ? await ctx.resolve("accounts", row.legacy_id.trim()) : null;
        if (own !== taken.id) r.fail("account_number", `Account number ${number} is already used by another account`);
      }
    }
    return r.done({
      number,
      customer,
      category,
      parent,
      commercial,
      service,
      serviceReason: reasonText,
      openedDate,
      membershipClass: klass,
      legacyCommercial: commercialRaw,
      legacyService: serviceRaw,
    });
  },
  async commit(tx, rows, ctx) {
    const viewer = wholeOrg(ctx.actorUserId);
    const byLegacy = new Map(rows.map((x) => [x.legacyId, x]));
    const done = new Map<string, CommitResult>();
    const visiting = new Set<string>();

    async function one(row: (typeof rows)[number]): Promise<CommitResult> {
      const m = row.mapped as unknown as AccountMapped;
      try {
        const customerId = await ctx.resolve("customers", m.customer);
        if (!customerId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Customer "${m.customer}" has not been created` });
        const categoryId = m.category ? await ctx.resolve("categories", m.category) : null;
        if (m.category && !categoryId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Category "${m.category}" has not been created` });
        let parentId: string | null = null;
        if (m.parent) {
          if (byLegacy.has(m.parent)) {
            if (visiting.has(m.parent)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Parent accounts of "${row.legacyId}" go round in a circle` });
            const before = await place(byLegacy.get(m.parent)!);
            if ("error" in before) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Parent account "${m.parent}" has not been created` });
            parentId = before.flowlessId;
          } else {
            parentId = await ctx.resolve("accounts", m.parent);
            if (!parentId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Parent account "${m.parent}" has not been created` });
          }
        }
        const id = await tx.transaction(async (nested) => {
          const env = { ...ctx.env, tx: nested };
          const opened = await openAccount(env, viewer, {
            customerId,
            ...(parentId ? { parentAccountId: parentId } : {}),
            categoryId,
            membershipClass: m.membershipClass,
            number: m.number,
            ...(m.openedDate ? { openedAt: noonUtc(m.openedDate) } : {}),
            carry: { commercialStatus: m.commercial, serviceStatus: m.service, serviceStatusReason: m.service === "CONNECTED" ? null : (m.serviceReason ?? DEFAULT_REASON[m.commercial]) },
          });
          const log = await logChange(env, opened, {
            kind: "import",
            reason: "Imported from the legacy system",
            payload: { legacyId: row.legacyId, batchId: ctx.batchId, legacyCommercialStatus: m.legacyCommercial, legacyServiceStatus: m.legacyService },
            fingerprint: fingerprintOfRequest({ kind: "import", legacyId: row.legacyId }),
          });
          await nested.update(account).set({ statusCommandId: log.id }).where(eq(account.id, opened.id));
          return (await reload(env, opened.id)).id;
        });
        return { legacyId: row.legacyId, flowlessId: id };
      } catch (error) {
        return { legacyId: row.legacyId, error: message(error) };
      }
    }

    /** Parents inside this chunk are made before their children. */
    async function place(row: (typeof rows)[number]): Promise<CommitResult> {
      const earlier = done.get(row.legacyId);
      if (earlier) return earlier;
      visiting.add(row.legacyId);
      const result = await one(row);
      visiting.delete(row.legacyId);
      done.set(row.legacyId, result);
      return result;
    }

    for (const row of rows) await place(row);
    return rows.map((r) => done.get(r.legacyId)!);
  },
  async rollback(tx, items, ctx) {
    const blocked: { legacyId: string; reason: string }[] = [];
    const ids = items.map((i) => i.flowlessId);
    const rows = ids.length ? await tx.select().from(account).where(inArray(account.id, ids)) : [];
    const byId = new Map(rows.map((r) => [r.id, r] as const));
    const depth = (id: string): number => {
      let d = 0;
      for (let p = byId.get(id)?.parentAccountId; p && byId.has(p); p = byId.get(p)?.parentAccountId) d += 1;
      return d;
    };
    const ordered = [...items].sort((a, b) => depth(b.flowlessId) - depth(a.flowlessId));
    await tx.execute(sql`select set_config('flowless.import_rollback', 'on', true)`);
    try {
      for (const item of ordered) {
        const row = byId.get(item.flowlessId);
        if (!row) continue;
        const later = await tx.select({ id: accountCommand.id }).from(accountCommand).where(and(eq(accountCommand.accountId, row.id), ne(accountCommand.kind, "import")));
        const holders = await tx.select({ id: accountHolder.id }).from(accountHolder).where(eq(accountHolder.accountId, row.id));
        if (later.length) {
          blocked.push({ legacyId: item.legacyId, reason: `its status or details changed since the import (${later.length} later command${later.length === 1 ? "" : "s"})` });
          continue;
        }
        if (holders.length > 1) {
          blocked.push({ legacyId: item.legacyId, reason: "its holder changed since the import" });
          continue;
        }
        try {
          await tx.transaction(async (nested) => {
            await nested.delete(accountHolder).where(eq(accountHolder.accountId, row.id));
            await nested.delete(accountCommand).where(eq(accountCommand.accountId, row.id));
            await nested.delete(account).where(eq(account.id, row.id));
          });
          await ctx.env.audit({ action: "accounts.account_remove", subjectType: "account", subjectId: row.id, before: { number: row.number, commercialStatus: row.commercialStatus, serviceStatus: row.serviceStatus }, reason: "Import rolled back" });
        } catch (error) {
          if (!isForeignKeyViolation(error)) throw error;
          blocked.push({ legacyId: item.legacyId, reason: "service points, applications or other records that were not part of this import still use this account" });
        }
      }
    } finally {
      await tx.execute(sql`select set_config('flowless.import_rollback', 'off', true)`);
    }
    return { blocked };
  },
}) satisfies EntityLoader;

interface PointMapped {
  account: string;
  address: string;
  scheme: string | null;
  zone: string | null;
  dma: string | null;
  route: string | null;
  status: ServicePointStatus;
  lat: number | null;
  lng: number | null;
}

const coordinate = (r: RowReader, key: string, limit: number): number | null => {
  const v = r.raw(key);
  if (!v) return null;
  if (!/^-?\d{1,3}(\.\d+)?$/.test(v) || Math.abs(Number(v)) > limit) {
    r.fail(key, `${key} "${v}" is not a number between -${limit} and ${limit}`);
    return null;
  }
  return Number(v);
};

export const servicePointsLoader = defineImportLoader({
  entity: "service_points",
  module: "accounts",
  columns: [
    { key: "account_legacy_id", label: "Account legacy ID", required: true, description: "The account this connection belongs to (in this batch or imported before).", example: "A1" },
    { key: "address", label: "Address", required: true, example: "Plot 14, Kahawa West" },
    { key: "scheme_legacy_id", label: "Scheme legacy ID", required: false, description: "A hierarchy row of kind scheme.", example: "H1" },
    { key: "zone_legacy_id", label: "Zone legacy ID", required: false, description: "A hierarchy row of kind zone or sub-zone.", example: "H2" },
    { key: "dma_legacy_id", label: "DMA legacy ID", required: false, description: "A hierarchy row of kind dma.", example: "H4" },
    { key: "route_legacy_id", label: "Route legacy ID", required: false, description: "A hierarchy row of kind route.", example: "H5" },
    { key: "connection_status", label: "Connection status", required: true, description: `Legacy words are mapped: ${accepted(LEGACY_POINT_WORDS)}.`, example: "connected" },
    { key: "latitude", label: "Latitude", required: false, example: "-1.1802" },
    { key: "longitude", label: "Longitude", required: false, example: "36.9255" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const acct = r.text("account_legacy_id", { required: true });
    const address = r.text("address", { required: true, max: 300 });
    const places = (["scheme", "zone", "dma", "route"] as const).map((k) => [k, r.text(`${k}_legacy_id`)] as const);
    const raw = r.text("connection_status", { required: true });
    const status = raw ? mapWord(LEGACY_POINT_WORDS, raw) : null;
    if (raw && !status) r.fail("connection_status", `connection_status "${raw}" is not a known status; use ${accepted(LEGACY_POINT_WORDS)}`);
    const lat = coordinate(r, "latitude", 90);
    const lng = coordinate(r, "longitude", 180);
    if ((lat === null) !== (lng === null)) r.fail(lat === null ? "latitude" : "longitude", "Give both latitude and longitude, or neither");
    if (acct && !(await ctx.exists("accounts", acct))) r.fail("account_legacy_id", `Account "${acct}" is not in this batch and was not imported before`);
    for (const [k, id] of places) if (id && !(await ctx.exists("hierarchy", id))) r.fail(`${k}_legacy_id`, `${k[0]!.toUpperCase()}${k.slice(1)} "${id}" is not in the hierarchy of this batch and was not imported before`);
    return r.done({ account: acct, address, scheme: places[0]![1], zone: places[1]![1], dma: places[2]![1], route: places[3]![1], status, lat, lng });
  },
  async commit(tx, rows, ctx) {
    const viewer = wholeOrg(ctx.actorUserId);
    const out: CommitResult[] = [];
    for (const row of rows) {
      const m = row.mapped as unknown as PointMapped;
      try {
        const accountId = await ctx.resolve("accounts", m.account);
        if (!accountId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Account "${m.account}" has not been created` });
        const place: Record<"schemeId" | "zoneId" | "dmaId" | "routeId", string | null> = { schemeId: null, zoneId: null, dmaId: null, routeId: null };
        for (const [key, legacy] of [["schemeId", m.scheme], ["zoneId", m.zone], ["dmaId", m.dma], ["routeId", m.route]] as const) {
          if (!legacy) continue;
          const id = await ctx.resolve("hierarchy", legacy);
          if (!id) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `"${legacy}" has not been created in the hierarchy` });
          place[key] = id;
        }
        const created = await tx.transaction((nested) =>
          createServicePoint({ ...ctx.env, tx: nested }, viewer, {
            accountId,
            address: tidy(m.address),
            ...(m.lat !== null && m.lng !== null ? { location: { lat: m.lat, lng: m.lng } } : {}),
            ...place,
            connectionStatus: m.status,
          }),
        );
        out.push({ legacyId: row.legacyId, flowlessId: created.id });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    const blocked: { legacyId: string; reason: string }[] = [];
    await tx.execute(sql`select set_config('flowless.import_rollback', 'on', true)`);
    try {
      for (const item of items) {
        const [row] = await tx.select().from(servicePoint).where(eq(servicePoint.id, item.flowlessId));
        if (!row) continue;
        try {
          await tx.transaction(async (nested) => {
            await nested.delete(servicePoint).where(eq(servicePoint.id, row.id));
          });
          await ctx.env.audit({ action: "accounts.service_point_remove", subjectType: "service_point", subjectId: row.id, before: { accountId: row.accountId, address: row.address }, reason: "Import rolled back" });
        } catch (error) {
          if (!isForeignKeyViolation(error)) throw error;
          blocked.push({ legacyId: item.legacyId, reason: "relocations or other records that were not part of this import still use this service point" });
        }
      }
    } finally {
      await tx.execute(sql`select set_config('flowless.import_rollback', 'off', true)`);
    }
    return { blocked };
  },
}) satisfies EntityLoader;


