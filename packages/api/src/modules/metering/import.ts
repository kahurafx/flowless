import { meter, meterEvent, reading } from "@flowless/db/schema/metering";
import { canMoveMeter, MAX_DIAL_DIGITS, MIN_DIAL_DIGITS, READING_PURPOSES, READING_QUALITIES, type MeterStatus, addDays, todayIn } from "@flowless/shared-types";
import type { Transaction } from "@flowless/db";
import { TRPCError } from "@trpc/server";
import { and, eq, ne, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { servicePointOwners } from "../accounts";
import type { UserActionEnv } from "../../kernel/action-env";
import { defineImportLoader, type CommitResult, type EntityLoader } from "../../kernel/import-loader-registry";
import { RowReader } from "../../kernel/import-values";
import { installMeter, removeMeter } from "./installations";
import { readingById } from "./reads";
import { readingsFor } from "./reads";
import { recordReading, voidReading } from "./readings";
import { changeMeterStatus, registerMeter } from "./register";
import { appendStep, fingerprintOf, lockMeter } from "./steps";
import { organizationTimeZone, organizationToday } from "../../kernel/regional";

/*
 * Import loaders for meters and last readings (M-01, M-02, Q-03, Q-05, Q-07, Q-08). A meter row is the register entry
 * plus, when it names a service point, its installation (an installed meter becomes meter + installation, a removed
 * one an installation that is already closed). All of it goes through the Metering use cases, so the meter's event
 * log and the audit say `import`. A last reading is one reading per meter written with source `import` and its
 * original date: valid, so it is the trusted baseline (Q-08), or voided when the legacy system had voided it.
 * Readings are insert-only, so rolling them back voids them; meters are never deleted, so rolling them back removes
 * them from their service point and disposes them (with the reason below), and importing the same serial again
 * after such a rollback re-registers that meter instead of failing on the serial.
 */

const message = (error: unknown) => (error instanceof TRPCError ? error.message : error instanceof Error ? error.message : String(error));
const fold = (v: string) => v.trim().toLowerCase().replace(/[\s-]+/g, "_");

export const IMPORT_ROLLBACK_REASON = "Import rolled back";

/** Legacy words for a meter's status. A word that is not listed is an error naming the accepted ones. */
export const LEGACY_METER_WORDS: Readonly<Record<MeterStatus, readonly string[]>> = {
  procured: ["procured", "ordered", "purchased"],
  in_stock: ["in_stock", "stock", "store", "new", "available"],
  issued: ["issued"],
  installed: ["installed", "in_service", "fitted", "active"],
  tested: ["tested", "testing", "calibration"],
  replaced: ["replaced", "swapped"],
  disposed: ["disposed", "scrapped", "retired", "condemned"],
};
const mapStatus = (raw: string): MeterStatus | null => {
  const word = fold(raw);
  for (const [status, words] of Object.entries(LEGACY_METER_WORDS) as [MeterStatus, readonly string[]][]) if (status === word || words.includes(word)) return status;
  return null;
};
const acceptedWords = Object.entries(LEGACY_METER_WORDS).map(([s, w]) => `${w.join("/")} = ${s}`).join("; ");

/** A date at a time of day, but never later than now (a record cannot be dated in the future). */
const at = (isoDate: string, time: string) => new Date(Math.min(new Date(`${isoDate}T${time}Z`).getTime(), Date.now()));

/**
 * The date a stored reading counts as: the organization's (NF-33), except that an imported one anchored at noon UTC
 * carries the legacy file's date.
 */
const readingDay = (r: { readAt: Date; source: string }, timeZone: string) =>
  r.source === "import" && r.readAt.toISOString().endsWith("T12:00:00.000Z") ? r.readAt.toISOString().slice(0, 10) : todayIn(timeZone, r.readAt);

interface MeterMapped {
  serial: string;
  model: string;
  dialDigits: number;
  status: MeterStatus;
  servicePoint: string | null;
  installedAt: string | null;
  removedAt: string | null;
}

const NOT_INSTALLED_TARGETS: readonly MeterStatus[] = ["procured", "in_stock", "issued", "tested", "disposed"];
const REMOVAL_TARGETS: readonly MeterStatus[] = ["in_stock", "tested", "replaced", "disposed"];

/**
 * A meter an import left disposed (a rollback disposed it, or the legacy system had disposed it) and that nobody
 * touched since: every step of its log came from an import. The same serial imported again takes it back.
 */
async function retiredBy(tx: Transaction, serial: string) {
  const [row] = await tx.select().from(meter).where(sql`lower(btrim(${meter.serial})) = lower(btrim(${serial}))`);
  if (!row) return { row: null, retired: false };
  if (row.status !== "disposed") return { row, retired: false };
  const others = await tx.select({ id: meterEvent.id }).from(meterEvent).where(and(eq(meterEvent.meterId, row.id), ne(meterEvent.source, "import"))).limit(1);
  return { row, retired: others.length === 0 };
}

export const metersLoader = defineImportLoader({
  entity: "meters",
  module: "metering",
  columns: [
    { key: "serial", label: "Serial number", required: true, description: "Unique in the organization, ignoring case.", example: "KW-000123" },
    { key: "model", label: "Model", required: false, example: "Zenner MTK" },
    { key: "dial_digits", label: "Dial digits", required: true, description: `${MIN_DIAL_DIGITS} to ${MAX_DIAL_DIGITS}.`, example: "5" },
    { key: "status", label: "Status", required: true, description: `Legacy words are mapped: ${acceptedWords}.`, example: "installed" },
    { key: "service_point_legacy_id", label: "Service point legacy ID", required: false, description: "Where the meter is or was installed (installed and removed meters need it).", example: "SP1" },
    { key: "installed_at", label: "Installed at", required: false, description: "Date installed, e.g. 2021-03-15.", example: "2021-03-15" },
    { key: "removed_at", label: "Removed at", required: false, description: "Date removed, if it is no longer there; then the status says where it went (in_stock, tested, replaced, disposed).", example: "" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const serial = r.text("serial", { required: true, max: 64 });
    const model = r.text("model", { max: 120 }) ?? "";
    const digitsRaw = r.text("dial_digits", { required: true });
    let dialDigits: number | null = null;
    if (digitsRaw) {
      dialDigits = /^\d{1,2}$/.test(digitsRaw) ? Number(digitsRaw) : null;
      if (dialDigits === null || dialDigits < MIN_DIAL_DIGITS || dialDigits > MAX_DIAL_DIGITS) {
        r.fail("dial_digits", `dial_digits "${digitsRaw}" must be a whole number from ${MIN_DIAL_DIGITS} to ${MAX_DIAL_DIGITS}`);
        dialDigits = null;
      }
    }
    const statusRaw = r.text("status", { required: true });
    const status = statusRaw ? mapStatus(statusRaw) : null;
    if (statusRaw && !status) r.fail("status", `status "${statusRaw}" is not a known meter status; use ${acceptedWords}`);
    const sp = r.text("service_point_legacy_id");
    const installedAt = r.date("installed_at");
    const removedAt = r.date("removed_at");
    const today = await organizationToday(ctx.tx);
    if (installedAt && installedAt > today) r.fail("installed_at", "installed_at is in the future");
    if (removedAt && removedAt > today) r.fail("removed_at", "removed_at is in the future");
    if (installedAt && removedAt && removedAt < installedAt) r.fail("removed_at", "removed_at is before installed_at");
    if (sp && !(await ctx.exists("service_points", sp))) r.fail("service_point_legacy_id", `Service point "${sp}" is not in this batch and was not imported before`);
    if (status) {
      if (status === "installed") {
        if (!sp) r.fail("service_point_legacy_id", "An installed meter needs its service point");
        if (!installedAt) r.fail("installed_at", "An installed meter needs installed_at");
        if (removedAt) r.fail("removed_at", "An installed meter has not been removed: leave removed_at empty or change the status");
      } else if (removedAt) {
        if (!sp || !installedAt) r.fail("removed_at", "A removed meter needs its service point and installed_at");
        if (!REMOVAL_TARGETS.includes(status)) r.fail("status", `A removed meter is ${REMOVAL_TARGETS.join(", ")}; "${statusRaw}" is not`);
      } else {
        if (sp || installedAt) r.fail("status", `A meter with a service point and no removed_at is installed, not "${statusRaw}"`);
        if (!NOT_INSTALLED_TARGETS.includes(status)) r.fail("status", `A meter that was never installed cannot be ${status}`);
      }
    }
    if (serial) {
      const found = await retiredBy(ctx.tx, serial);
      if (found.row && !found.retired) {
        const own = row.legacy_id ? await ctx.resolve("meters", row.legacy_id.trim()) : null;
        if (own !== found.row.id) r.fail("serial", `A meter with serial ${serial} is already in the register`);
      }
      if (found.retired && dialDigits !== null && found.row!.dialDigits !== dialDigits) r.fail("dial_digits", `Serial ${serial} was imported before with ${found.row!.dialDigits} dial digits`);
    }
    return r.done({ serial, model, dialDigits, status, servicePoint: sp, installedAt, removedAt });
  },
  async commit(tx, rows, ctx) {
    const out: CommitResult[] = [];
    for (const row of rows) {
      const m = row.mapped as unknown as MeterMapped;
      try {
        const id = await tx.transaction(async (nested) => {
          const env: UserActionEnv = { ...ctx.env, tx: nested };
          let spId: string | null = null;
          if (m.servicePoint) {
            spId = await ctx.resolve("service_points", m.servicePoint);
            if (!spId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Service point "${m.servicePoint}" has not been created` });
          }
          const found = await retiredBy(nested, m.serial);
          let meterId: string;
          if (found.row && found.retired) {
            // Adopt the meter an import rollback disposed: it goes back to stock and is imported over again.
            await lockMeter(nested, found.row.id);
            const event = await appendStep(env, { meterId: found.row.id, kind: "status_change", from: "disposed", to: "in_stock", reason: "Imported again after a rollback", fingerprint: fingerprintOf({ adopt: found.row.id, batch: ctx.batchId }) });
            await nested.update(meter).set({ status: "in_stock", statusEventId: event.id, model: m.model }).where(eq(meter.id, found.row.id));
            meterId = found.row.id;
          } else {
            const registered = await registerMeter(env, { serial: m.serial, model: m.model, dialDigits: m.dialDigits, status: m.status === "procured" ? "procured" : "in_stock", note: "Imported from the legacy system", kind: "customer" });
            meterId = registered.meter.id;
          }
          if (spId) {
            await installMeter(env, { meterId, servicePointId: spId, installedAt: at(m.installedAt!, "00:00:00") });
            if (m.removedAt) {
              await removeMeter(env, { meterId, removedAt: at(m.removedAt, "23:59:59"), to: m.status as "in_stock" | "tested" | "replaced" | "disposed", reason: "Imported: removed in the legacy system" });
            }
          } else if (m.status !== "procured" && m.status !== "in_stock" && !(found.retired)) {
            await changeMeterStatus(env, { meterId, to: m.status, reason: "Imported: status in the legacy system" });
          } else if (found.retired && m.status !== "in_stock") {
            await changeMeterStatus(env, { meterId, to: m.status, reason: "Imported: status in the legacy system" });
          }
          return meterId;
        });
        out.push({ legacyId: row.legacyId, flowlessId: id });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    const blocked: { legacyId: string; reason: string }[] = [];
    for (const item of items) {
      const [m] = await tx.select().from(meter).where(eq(meter.id, item.flowlessId));
      if (!m) continue;
      const others = await tx.select({ id: meterEvent.id }).from(meterEvent).where(and(eq(meterEvent.meterId, m.id), ne(meterEvent.source, "import")));
      if (others.length) {
        blocked.push({ legacyId: item.legacyId, reason: `it was changed since the import (${others.length} later step${others.length === 1 ? "" : "s"} in its log)` });
        continue;
      }
      const live = await tx.select({ id: reading.id }).from(reading).where(eq(reading.meterId, m.id)).limit(1);
      const valid = live.length ? await readingsFor(tx, { meterId: m.id, validOnly: true, limit: 1 }) : [];
      if (valid.length) {
        blocked.push({ legacyId: item.legacyId, reason: "it has valid readings that were not part of this import" });
        continue;
      }
      const env = ctx.env;
      try {
        await tx.transaction(async (nested) => {
          const e: UserActionEnv = { ...env, tx: nested };
          if (m.status === "installed") await removeMeter(e, { meterId: m.id, removedAt: new Date(), to: "disposed", reason: IMPORT_ROLLBACK_REASON });
          else if (m.status !== "disposed") {
            if (!canMoveMeter(m.status, "disposed")) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `a ${m.status} meter cannot be disposed` });
            await changeMeterStatus(e, { meterId: m.id, to: "disposed", reason: IMPORT_ROLLBACK_REASON });
          }
        });
      } catch (error) {
        blocked.push({ legacyId: item.legacyId, reason: message(error) });
      }
    }
    return { blocked };
  },
}) satisfies EntityLoader;

interface ReadingMapped {
  meter: string;
  value: number;
  readAt: string;
  quality: (typeof READING_QUALITIES)[number];
  voided: boolean;
}

export const lastReadingsLoader = defineImportLoader({
  entity: "last_readings",
  module: "metering",
  columns: [
    { key: "meter_legacy_id", label: "Meter legacy ID", required: true, description: "The meter this reading is of (in this batch or imported before). At most one valid reading per meter; voided ones may repeat.", example: "M1" },
    { key: "value", label: "Reading", required: true, description: "The dial value: a whole number that fits the meter's dial.", example: "1842" },
    { key: "read_at", label: "Read at", required: true, description: "The date it was read, e.g. 2024-06-28. Not before the meter was installed.", example: "2024-06-28" },
    { key: "quality", label: "Quality", required: false, description: `${READING_QUALITIES.join(", ")} (default good).`, example: "good" },
    { key: "voided", label: "Voided", required: false, description: "yes when the legacy system had voided this reading; it is stored as voided and is not a baseline.", example: "no" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const meterRef = r.text("meter_legacy_id", { required: true });
    const raw = r.text("value", { required: true });
    let value: number | null = null;
    if (raw) {
      if (!/^\d{1,15}$/.test(raw)) r.fail("value", `value "${raw}" is not a whole number of zero or more`);
      else value = Number(raw);
    }
    const readAt = r.date("read_at", { required: true });
    if (readAt && readAt > (await organizationToday(ctx.tx))) r.fail("read_at", "read_at is in the future");
    const quality = r.choice("quality", READING_QUALITIES, { fallback: "good" });
    const voided = r.yesNo("voided") ?? false;
    if (meterRef) {
      if (!(await ctx.exists("meters", meterRef))) r.fail("meter_legacy_id", `Meter "${meterRef}" is not in this batch and was not imported before`);
      else if (value !== null) {
        let digits: number | null = null;
        const staged = await ctx.staged("meters", meterRef);
        if (staged) digits = Number(staged.dialDigits);
        else {
          const id = await ctx.resolve("meters", meterRef);
          if (id) digits = (await ctx.tx.select({ d: meter.dialDigits }).from(meter).where(eq(meter.id, id)))[0]?.d ?? null;
        }
        if (digits !== null && value >= 10 ** digits) r.fail("value", `A ${digits}-digit dial cannot show ${value}`);
      }
    }
    return r.done({ meter: meterRef, value, readAt, quality, voided });
  },
  async commit(tx, rows, ctx) {
    const out: CommitResult[] = [];
    for (const row of rows) {
      const m = row.mapped as unknown as ReadingMapped;
      try {
        const meterId = await ctx.resolve("meters", m.meter);
        if (!meterId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Meter "${m.meter}" has not been created` });
        const id = await tx.transaction(async (nested) => {
          const env: UserActionEnv = { ...ctx.env, tx: nested };
          if (!m.voided) {
            const [existing] = await readingsFor(nested, { meterId, validOnly: true, limit: 1 });
            if (existing) throw new TRPCError({ code: "CONFLICT", message: `Meter "${m.meter}" already has a valid reading (${existing.value} on ${readingDay(existing, await organizationTimeZone(nested))}); only one last reading per meter is imported` });
          }
          const recorded = await recordReading(
            env,
            { id: randomUUID(), meterId, value: m.value, readAt: at(m.readAt, "12:00:00"), quality: m.quality, note: "Last reading from the legacy system", rolloverConfirmed: false },
            { source: "import", legacy: { voided: m.voided } },
          );
          return recorded.reading.id;
        });
        out.push({ legacyId: row.legacyId, flowlessId: id });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    const blocked: { legacyId: string; reason: string }[] = [];
    const mine = new Set(items.map((i) => i.flowlessId));
    for (const item of items) {
      const view = await readingById(tx, item.flowlessId);
      if (!view || view.status === "voided") continue;
      const others = (await readingsFor(tx, { meterId: view.meterId, validOnly: true })).filter((x) => !mine.has(x.id));
      if (others.length) {
        blocked.push({ legacyId: item.legacyId, reason: "later readings of this meter were taken after the import" });
        continue;
      }
      await voidReading(ctx.env, { readingId: view.id, reason: IMPORT_ROLLBACK_REASON });
    }
    return { blocked };
  },
}) satisfies EntityLoader;

/** Marks readings written by the history loader: only these are voided when that import is rolled back. */
export const HISTORY_NOTE = "History reading from the legacy system";

interface HistoryMapped extends ReadingMapped {
  purpose: (typeof READING_PURPOSES)[number];
}

/*
 * Reading history (Q-04, Q-05, Q-07): older readings of a meter, insert-only, source `import`, original dates, no
 * validation, exception or policy (like the last reading). The last reading from `last_readings` stays the one trusted
 * baseline: a history reading must be older than it, and the same meter, day and value as one already there is an
 * idempotent skip. A voided legacy reading is stored voided.
 */
export const readingHistoryLoader = defineImportLoader({
  entity: "reading_history",
  module: "metering",
  columns: [
    { key: "meter_legacy_id", label: "Meter legacy ID", required: true, example: "M1" },
    { key: "value", label: "Reading", required: true, description: "The dial value: a whole number that fits the meter's dial.", example: "17650" },
    { key: "read_at", label: "Read at", required: true, description: "The date it was read. Must be before the meter's last reading (the baseline from last_readings); the same date and value as an existing reading is skipped as already there.", example: "2024-02-27" },
    { key: "quality", label: "Quality", required: false, description: `${READING_QUALITIES.join(", ")} (default good).`, example: "good" },
    { key: "voided", label: "Voided", required: false, description: "yes when the legacy system had voided this reading; it is stored as voided.", example: "no" },
    { key: "purpose", label: "Purpose", required: false, description: `${READING_PURPOSES.join(", ")} (default routine).`, example: "routine" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const meterRef = r.text("meter_legacy_id", { required: true });
    const raw = r.text("value", { required: true });
    let value: number | null = null;
    if (raw) {
      if (!/^\d{1,15}$/.test(raw)) r.fail("value", `value "${raw}" is not a whole number of zero or more`);
      else value = Number(raw);
    }
    const readAt = r.date("read_at", { required: true });
    if (readAt && readAt > (await organizationToday(ctx.tx))) r.fail("read_at", "read_at is in the future");
    const quality = r.choice("quality", READING_QUALITIES, { fallback: "good" });
    const purpose = r.choice("purpose", READING_PURPOSES, { fallback: "routine" });
    const voided = r.yesNo("voided") ?? false;
    if (meterRef) {
      if (!(await ctx.exists("meters", meterRef))) r.fail("meter_legacy_id", `Meter "${meterRef}" is not in this batch and was not imported before`);
      else if (value !== null) {
        let digits: number | null = null;
        const staged = await ctx.staged("meters", meterRef);
        if (staged) digits = Number(staged.dialDigits);
        else {
          const id = await ctx.resolve("meters", meterRef);
          if (id) digits = (await ctx.tx.select({ d: meter.dialDigits }).from(meter).where(eq(meter.id, id)))[0]?.d ?? null;
        }
        if (digits !== null && value >= 10 ** digits) r.fail("value", `A ${digits}-digit dial cannot show ${value}`);
      }
    }
    return r.done({ meter: meterRef, value, readAt, quality, voided, purpose });
  },
  async commit(tx, rows, ctx) {
    const out: CommitResult[] = [];
    for (const row of rows) {
      const m = row.mapped as unknown as HistoryMapped;
      try {
        const id = await tx.transaction(async (nested) => {
          const meterId = await ctx.resolve("meters", m.meter);
          if (!meterId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Meter "${m.meter}" has not been created` });
          const env: UserActionEnv = { ...ctx.env, tx: nested };
          // The same meter, day, value and voided state is already there (the last reading, an earlier run): skip it.
          const timeZone = await organizationTimeZone(nested);
          // Two days either side cover every zone; `readingDay` says which of them are on the row's date.
          const near = await readingsFor(nested, { meterId, from: new Date(`${addDays(m.readAt, -2)}T00:00:00Z`), to: new Date(`${addDays(m.readAt, 2)}T23:59:59.999Z`), validOnly: false });
          const twin = near.find((x) => readingDay(x, timeZone) === m.readAt && x.value === m.value && (x.status === "voided") === m.voided && x.purpose === m.purpose);
          if (twin) return twin.id;
          if (!m.voided) {
            // A history reading can never become a second baseline: it must be older than the meter's trusted last reading.
            const [latest] = await readingsFor(nested, { meterId, validOnly: true, limit: 1 });
            if (!latest) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Meter "${m.meter}" has no last reading yet: import last_readings first so this history cannot become its baseline` });
            const latestDay = readingDay(latest, timeZone);
            if (m.readAt >= latestDay) {
              throw new TRPCError({ code: "PRECONDITION_FAILED", message: `A reading dated ${m.readAt} is not older than the meter's last reading (${latest.value} on ${latestDay}); history before the baseline only` });
            }
          }
          const recorded = await recordReading(env, { id: randomUUID(), meterId, value: m.value, readAt: at(m.readAt, "12:00:00"), quality: m.quality, note: HISTORY_NOTE, rolloverConfirmed: false }, { source: "import", purpose: m.purpose, legacy: { voided: m.voided } });
          return recorded.reading.id;
        });
        out.push({ legacyId: row.legacyId, flowlessId: id });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    for (const item of items) {
      const view = await readingById(tx, item.flowlessId);
      // Only the readings this loader wrote; a reading it found already there (the last reading, a live one) stays.
      if (!view || view.status === "voided" || view.note !== HISTORY_NOTE) continue;
      await voidReading(ctx.env, { readingId: view.id, reason: IMPORT_ROLLBACK_REASON });
    }
    return { blocked: [] };
  },
}) satisfies EntityLoader;

export const meteringImportLoaders = [metersLoader, lastReadingsLoader, readingHistoryLoader] as const;

export interface MeterWithoutBaseline {
  meterId: string;
  servicePointId: string;
  accountId: string | null;
}

/**
 * Installed customer meters that have no trusted last reading: no valid, cleared, actual reading at all (Q-08). After
 * an import this is the list of metered accounts that cannot yet be billed from a baseline; the `NO_BASELINE` hold
 * (Phase 8 M5) reads it. A voided or estimated reading does not count.
 */
export async function metersWithoutBaseline(tx: Transaction): Promise<MeterWithoutBaseline[]> {
  const rows = await tx.execute<{ meter_id: string; service_point_id: string }>(sql`
    select m.id as meter_id, i.service_point_id
      from metering.meter m
      join metering.installation i on i.organization_id = m.organization_id and i.meter_id = m.id and i.removed_at is null
     where m.kind = 'customer'
       and not exists (
         select 1 from metering.reading r
           join lateral (select s.status, s.cleared from metering.reading_status s where s.organization_id = r.organization_id and s.reading_id = r.id order by s.seq desc limit 1) st on true
          where r.organization_id = m.organization_id and r.meter_id = m.id and r.source <> 'estimate' and st.status = 'valid' and st.cleared)
     order by m.serial`);
  const owners = new Map((await servicePointOwners(tx, rows.map((x) => x.service_point_id))).map((o) => [o.servicePointId, o.accountId] as const));
  return rows.map((x) => ({ meterId: x.meter_id, servicePointId: x.service_point_id, accountId: owners.get(x.service_point_id) ?? null }));
}

