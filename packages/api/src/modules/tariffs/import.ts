import { category, chargeItem, tariff, tariffVersion } from "@flowless/db/schema/tariffs";
import { CHARGE_RECURRENCES, CHARGE_TYPES, FLAT_BASES, TARIFF_TYPES, validateTariffContent, versionInForce, type TariffContent } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { eq, inArray, sql } from "drizzle-orm";
import { defineImportLoader, type CommitResult, type EntityLoader } from "../../kernel/import-loader-registry";
import { parseMinorUnits, RowReader } from "../../kernel/import-values";
import { assignToCategory, createCategory, setActive as setCategoryActive, CODE } from "./categories";
import { appendAmount, createChargeItem, setActive as setChargeItemActive } from "./charge-items";
import { assignmentsOf, amountsOf, tariffVersions, type TariffRow } from "./service";
import { appendTariffVersion, createTariff } from "./tariffs";
import { tidy } from "../../kernel/text";

/*
 * Import loaders for Tariffs (T-01, T-02, T-07; Q-03, Q-05, Q-07): `categories`, `tariffs` and `charge_items`.
 * They create through the module's own use cases (`createCategory`, `createTariff` + `appendTariffVersion`,
 * `createChargeItem`, `assignToCategory`), so validation, dating, audit and events are the ones the screens get.
 *
 * Money is written in major units with at most 2 decimals and converted exactly to minor units. A tariff row is
 * one VERSION of a tariff (its legacy id is the version's); rows with the same tariff name are versions of one
 * tariff. Bands are one cell, `0-6=82.50; 6-20=120; 20-=160`, with any number of bands (OQ-1: the bands above
 * 300 units are unconfirmed, so nothing assumes a count). Tariff data is append-only (no DELETE for the app role),
 * so a rollback RETIRES what the batch created (inactive), and a later import of the same code or name adopts the
 * retired record again instead of failing on the unique key.
 */

const message = (error: unknown) => (error instanceof TRPCError ? error.message : error instanceof Error ? error.message : String(error));

/* ---------- categories ---------- */

export const categoriesLoader = defineImportLoader({
  entity: "categories",
  module: "tariffs",
  columns: [
    { key: "code", label: "Code", required: true, description: "Lower-case letters, digits and underscores, starting with a letter. Never changes.", example: "domestic" },
    { key: "name", label: "Name", required: true, example: "Domestic" },
  ],
  validate(row) {
    const r = new RowReader(row);
    const code = r.text("code", { required: true });
    const name = r.text("name", { required: true, max: 120 });
    if (code && !CODE.safeParse(code).success) r.fail("code", `code "${code}" must be lower-case letters, digits and underscores, starting with a letter (for example domestic_metered)`);
    return r.done({ code, name });
  },
  async commit(tx, rows, ctx) {
    const out: CommitResult[] = [];
    for (const row of rows) {
      const m = row.mapped as { code: string; name: string };
      try {
        out.push({
          legacyId: row.legacyId,
          flowlessId: await tx.transaction(async (nested) => {
            const env = { ...ctx.env, tx: nested };
            const [existing] = await nested.select().from(category).where(eq(category.code, m.code));
            if (!existing) return (await createCategory(env, m)).id;
            if (existing.active) throw new TRPCError({ code: "CONFLICT", message: `A category with code "${m.code}" already exists and was not made by an import` });
            await setCategoryActive(env, existing.id, true);
            return existing.id;
          }),
        });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    for (const item of items) await setCategoryActive(ctx.env, item.flowlessId, false);
    return { blocked: [] };
  },
}) satisfies EntityLoader;

/* ---------- charge items ---------- */

export const chargeItemsLoader = defineImportLoader({
  entity: "charge_items",
  module: "tariffs",
  columns: [
    { key: "code", label: "Code", required: true, description: "Lower-case letters, digits and underscores. Never changes.", example: "meter_rent" },
    { key: "name", label: "Name", required: true, example: "Meter rent" },
    { key: "type", label: "Type", required: true, description: `One of: ${CHARGE_TYPES.join(", ")}.`, example: "recurring" },
    { key: "recurrence", label: "Recurrence", required: false, description: "Recurring items only: monthly (default), quarterly or annually.", example: "monthly" },
    { key: "amount", label: "Amount", required: false, description: "Major units, at most 2 decimals. Not for usage items (a tariff prices those).", example: "50.00" },
    { key: "effective_from", label: "Effective from", required: false, description: "Date the amount applies from (2024-03-31 or 31/03/2024). Required with an amount.", example: "2024-01-01" },
  ],
  validate(row) {
    const r = new RowReader(row);
    const code = r.text("code", { required: true });
    const name = r.text("name", { required: true, max: 120 });
    const type = r.choice("type", CHARGE_TYPES, { required: true });
    const recurrence = r.choice("recurrence", CHARGE_RECURRENCES);
    const amount = r.money("amount");
    const effectiveFrom = r.date("effective_from");
    if (code && !CODE.safeParse(code).success) r.fail("code", `code "${code}" must be lower-case letters, digits and underscores, starting with a letter`);
    if (recurrence && type && type !== "recurring") r.fail("recurrence", "Only a recurring item has a recurrence");
    if (amount !== null && type === "usage") r.fail("amount", "A usage item is priced by a tariff, not by an amount");
    if (amount !== null && !effectiveFrom) r.fail("effective_from", "effective_from is required with an amount");
    return r.done({ code, name, type, recurrence, amount: amount === null ? null : amount.toString(), effectiveFrom });
  },
  async commit(tx, rows, ctx) {
    const out: CommitResult[] = [];
    for (const row of rows) {
      const m = row.mapped as { code: string; name: string; type: (typeof CHARGE_TYPES)[number]; recurrence: (typeof CHARGE_RECURRENCES)[number] | null; amount: string | null; effectiveFrom: string | null };
      try {
        out.push({
          legacyId: row.legacyId,
          flowlessId: await tx.transaction(async (nested) => {
            const env = { ...ctx.env, tx: nested };
            const amount = m.amount === null ? undefined : BigInt(m.amount);
            const [existing] = await nested.select().from(chargeItem).where(eq(chargeItem.code, m.code));
            if (!existing) return (await createChargeItem(env, { code: m.code, name: m.name, type: m.type, recurrence: m.recurrence ?? undefined, amount, effectiveFrom: m.effectiveFrom ?? undefined })).id;
            if (existing.active) throw new TRPCError({ code: "CONFLICT", message: `A charge item with code "${m.code}" already exists and was not made by an import` });
            if (existing.type !== m.type) throw new TRPCError({ code: "CONFLICT", message: `Charge item "${m.code}" exists as ${existing.type}, not ${m.type}` });
            await setChargeItemActive(env, existing.id, true);
            if (amount !== undefined) {
              const same = (await amountsOf(nested, [existing.id])).some((a) => a.effectiveFrom === m.effectiveFrom && a.amount === amount);
              if (!same) await appendAmount(env, existing, { amount, effectiveFrom: m.effectiveFrom ?? undefined });
            }
            return existing.id;
          }),
        });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    for (const item of items) await setChargeItemActive(ctx.env, item.flowlessId, false);
    return { blocked: [] };
  },
}) satisfies EntityLoader;

/* ---------- tariffs ---------- */

type JsonContent =
  | { type: "increasing_block" | "decreasing_block"; bands: { from: number; to: number | null; rate: string }[] }
  | { type: "uniform"; rate: string }
  | { type: "flat_rate"; amounts: { key: string | null; amount: string }[] };

/** `0-6=82.50; 6-20=120; 20-=160` into bands (rates as minor-unit strings), or the problems found. */
export function parseBands(text: string): { bands: { from: number; to: number | null; rate: string }[] } | { problems: string[] } {
  const problems: string[] = [];
  const bands: { from: number; to: number | null; rate: string }[] = [];
  const tokens = text.split(/[;\n]/).map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return { problems: ["bands is empty; write bands like 0-6=82.50; 6-20=120; 20-=160"] };
  for (const token of tokens) {
    const m = /^(\d+)\s*(?:-|to)\s*(\d*)\s*=\s*(.+)$/i.exec(token);
    if (!m) {
      problems.push(`band "${token}" is not like 0-6=82.50 (from-to=rate; leave "to" empty for the open top band)`);
      continue;
    }
    const rate = parseMinorUnits(m[3]!);
    if (rate === null || rate < 0n) {
      problems.push(`band "${token}" has a rate that is not an amount with at most 2 decimals`);
      continue;
    }
    bands.push({ from: Number(m[1]), to: m[2] === "" ? null : Number(m[2]), rate: rate.toString() });
  }
  return problems.length ? { problems } : { bands };
}

/** `4=1500; 6=2000` (key=amount) or a single amount for a flat rate with no basis. */
export function parseFlatAmounts(text: string): { amounts: { key: string | null; amount: string }[] } | { problems: string[] } {
  const problems: string[] = [];
  const amounts: { key: string | null; amount: string }[] = [];
  const tokens = text.split(/[;\n]/).map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return { problems: ["flat_amounts is empty; write 1500 or key=amount pairs like 15mm=1500; 20mm=2500"] };
  for (const token of tokens) {
    const eq = token.lastIndexOf("=");
    const key = eq >= 0 ? token.slice(0, eq).trim() : null;
    const value = parseMinorUnits(eq >= 0 ? token.slice(eq + 1) : token);
    if (value === null || value < 0n || (eq >= 0 && !key)) problems.push(`amount "${token}" is not like 15mm=1500 or a plain amount with at most 2 decimals`);
    else amounts.push({ key: key || null, amount: value.toString() });
  }
  return problems.length ? { problems } : { amounts };
}

const toContent = (c: JsonContent): TariffContent =>
  c.type === "uniform"
    ? { type: "uniform", rate: BigInt(c.rate) }
    : c.type === "flat_rate"
      ? { type: "flat_rate", amounts: c.amounts.map((a) => ({ key: a.key, amount: BigInt(a.amount) })) }
      : { type: c.type, bands: c.bands.map((b) => ({ from: b.from, to: b.to, rate: BigInt(b.rate) })) };

const sameContent = (a: TariffContent, b: TariffContent) => JSON.stringify(a, (_, v) => (typeof v === "bigint" ? v.toString() : v)) === JSON.stringify(b, (_, v) => (typeof v === "bigint" ? v.toString() : v));

export const tariffsLoader = defineImportLoader({
  entity: "tariffs",
  module: "tariffs",
  columns: [
    { key: "tariff_name", label: "Tariff name", required: true, description: "Rows with the same name are versions of one tariff, created on its first row.", example: "Domestic metered" },
    { key: "type", label: "Type", required: true, description: `One of: ${TARIFF_TYPES.join(", ")}.`, example: "increasing_block" },
    { key: "flat_basis", label: "Flat basis", required: false, description: `Flat-rate tariffs only: ${FLAT_BASES.join(", ")} (default none).`, example: "none" },
    { key: "effective_from", label: "Effective from", required: true, description: "The date this version took effect in the old system (2024-03-31 or 31/03/2024).", example: "2023-07-01" },
    { key: "bands", label: "Bands", required: false, description: "Block tariffs: from-to=rate, separated by semicolons; units are cumulative, rates in major units; leave the last 'to' empty. Any number of bands.", example: "0-6=53.00; 6-20=119.00; 20-=162.00" },
    { key: "rate", label: "Rate", required: false, description: "Uniform tariffs: rate per unit in major units.", example: "95.50" },
    { key: "flat_amounts", label: "Flat amounts", required: false, description: "Flat-rate tariffs: a plain amount (no basis) or key=amount pairs separated by semicolons.", example: "1500.00" },
    { key: "note", label: "Note", required: false, example: "Gazette 2023" },
    { key: "category_legacy_id", label: "Category legacy ID", required: false, description: "Assigns this tariff to that category from the effective date.", example: "K1" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const name = r.text("tariff_name", { required: true, max: 120 });
    const type = r.choice("type", TARIFF_TYPES, { required: true });
    const flatBasis = r.choice("flat_basis", FLAT_BASES, { fallback: "none" });
    const effectiveFrom = r.date("effective_from", { required: true });
    const note = r.text("note", { max: 500 });
    const category = r.text("category_legacy_id");
    let content: JsonContent | null = null;
    if (type === "increasing_block" || type === "decreasing_block") {
      const parsed = parseBands(r.raw("bands"));
      if ("problems" in parsed) for (const p of parsed.problems) r.fail("bands", p);
      else content = { type, bands: parsed.bands };
    } else if (type === "uniform") {
      const rate = r.money("rate", { required: true });
      if (rate !== null) content = { type, rate: rate.toString() };
    } else if (type === "flat_rate") {
      const parsed = parseFlatAmounts(r.raw("flat_amounts"));
      if ("problems" in parsed) for (const p of parsed.problems) r.fail("flat_amounts", p);
      else content = { type, amounts: parsed.amounts };
    }
    if (type && type !== "flat_rate" && r.raw("flat_basis") && flatBasis !== "none") r.fail("flat_basis", "Only a flat-rate tariff has a basis");
    if (type && content && flatBasis) {
      const checked = validateTariffContent({ type, flatBasis }, toContent(content));
      if (!checked.ok) for (const p of checked.problems) r.fail(content.type === "flat_rate" ? "flat_amounts" : content.type === "uniform" ? "rate" : "bands", p);
    }
    if (category && !(await ctx.exists("categories", category))) r.fail("category_legacy_id", `Category "${category}" is not in this file and was not imported before`);
    return r.done({ name, type, flatBasis, effectiveFrom, note, category, content });
  },
  async commit(tx, rows, ctx) {
    const out: CommitResult[] = [];
    for (const row of rows) {
      const m = row.mapped as { name: string; type: (typeof TARIFF_TYPES)[number]; flatBasis: (typeof FLAT_BASES)[number]; effectiveFrom: string; note: string | null; category: string | null; content: JsonContent };
      try {
        out.push({
          legacyId: row.legacyId,
          flowlessId: await tx.transaction(async (nested) => {
            const env = { ...ctx.env, tx: nested };
            const content = toContent(m.content);
            const categoryId = m.category ? await ctx.resolve("categories", m.category) : null;
            if (m.category && !categoryId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Category "${m.category}" has not been created` });
            const [found] = await nested.select().from(tariff).where(sql`lower(${tariff.name}) = lower(${tidy(m.name)})`);
            let t: TariffRow = found ?? (await createTariff(env, { name: m.name, type: m.type, flatBasis: m.flatBasis, content }));
            if (found && (found.type !== m.type || found.flatBasis !== (m.type === "flat_rate" ? m.flatBasis : "none"))) {
              throw new TRPCError({ code: "CONFLICT", message: `Tariff "${found.name}" exists as ${found.type.replace("_", " ")}; a tariff's type never changes` });
            }
            let versionId: string;
            const same = found ? (await tariffVersions(nested, t)).find((v) => v.effectiveFrom === m.effectiveFrom) : undefined;
            if (same) {
              if (!sameContent(same.content, content)) throw new TRPCError({ code: "CONFLICT", message: `Tariff "${t.name}" already has a different version dated ${m.effectiveFrom}` });
              if (!t.active) {
                await nested.update(tariff).set({ active: true, updatedAt: new Date() }).where(eq(tariff.id, t.id));
                await env.audit({ action: "tariffs.tariff_update", subjectType: "tariff", subjectId: t.id, before: { active: false }, after: { active: true } });
                t = { ...t, active: true };
              }
              versionId = same.id;
            } else {
              versionId = (await appendTariffVersion(env, t, { content, effectiveFrom: m.effectiveFrom, note: m.note ?? undefined })).id;
            }
            if (categoryId) {
              const history = await assignmentsOf(nested, [categoryId]);
              if (versionInForce(history, m.effectiveFrom)?.tariffId !== t.id) {
                await assignToCategory(env, { categoryId, tariffId: t.id, effectiveFrom: m.effectiveFrom, reason: "Data import" });
              }
            }
            return versionId;
          }),
        });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    const ids = items.map((i) => i.flowlessId);
    const mine = await tx.select({ id: tariffVersion.id, tariffId: tariffVersion.tariffId }).from(tariffVersion).where(inArray(tariffVersion.id, ids));
    const tariffIds = [...new Set(mine.map((v) => v.tariffId))];
    const all = tariffIds.length ? await tx.select({ id: tariffVersion.id, tariffId: tariffVersion.tariffId }).from(tariffVersion).where(inArray(tariffVersion.tariffId, tariffIds)) : [];
    const imported = new Set(ids);
    const blocked: { legacyId: string; reason: string }[] = [];
    const byVersion = new Map(items.map((i) => [i.flowlessId, i.legacyId]));
    for (const tariffId of tariffIds) {
      const versions = all.filter((v) => v.tariffId === tariffId);
      if (versions.every((v) => imported.has(v.id))) continue;
      for (const v of versions) if (imported.has(v.id)) blocked.push({ legacyId: byVersion.get(v.id)!, reason: "its tariff also has versions that were not imported, and versions cannot be removed" });
    }
    if (blocked.length) return { blocked };
    for (const tariffId of tariffIds) {
      const [t] = await tx.select().from(tariff).where(eq(tariff.id, tariffId));
      if (t?.active) {
        await tx.update(tariff).set({ active: false, updatedAt: new Date() }).where(eq(tariff.id, tariffId));
        await ctx.env.audit({ action: "tariffs.tariff_update", subjectType: "tariff", subjectId: tariffId, before: { active: true }, after: { active: false } });
      }
    }
    return { blocked: [] };
  },
}) satisfies EntityLoader;

export const tariffsImportLoaders = [categoriesLoader, tariffsLoader, chargeItemsLoader] as const;
